import React, { useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import Peer from 'peerjs';
import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate';
import './styles.css';

const TEAM_COLORS = ['#d84d37', '#3576df', '#39946a', '#d2a72c'];
const MODIFIERS = [
  { id: 'normal', label: 'Classique', detail: 'Rien ne change', icon: '○' },
  { id: 'double', label: 'Points x2', detail: 'Réponse juste = 2 points', icon: '×2' },
  { id: 'triple', label: 'Points x3', detail: 'Réponse juste = 3 points', icon: '×3' },
  { id: 'one-sec', label: 'Une seconde', detail: 'Extrait limité à 1 seconde', icon: '1s' },
  { id: 'short', label: 'Extrait 5 s', detail: 'Extrait limité à 5 secondes', icon: '5s' },
  { id: 'slow', label: 'Au ralenti', detail: 'Lecture à 0,5×', icon: '½' },
  { id: 'fast', label: 'Accéléré', detail: 'Lecture à 1,5×', icon: '1½' },
  { id: 'reverse', label: 'À l’envers', detail: 'Lecture inversée (fichiers audio)', icon: '↶' },
  { id: 'minus', label: 'Malus −1', detail: 'Mauvaise réponse : −1 point', icon: '−1' },
];

const makeCode = () => Math.random().toString(36).slice(2, 7).toUpperCase();
const clipLimitFor = (modifiers) => modifiers.includes('one-sec') ? 1 : modifiers.includes('short') ? 5 : 15;
const pointsFor = (modifier) => modifier === 'triple' ? 3 : modifier === 'double' ? 2 : 1;
const PLAYLIST_DB = 'blindroom-playlists';
const emptyGame = (teams = 2) => ({
  title: '', teams: Array.from({ length: teams }, (_, index) => ({ id: index + 1, name: `Équipe ${index + 1}`, score: 0, captainId: null })),
  players: [], tracks: [], phase: 'lobby', round: -1, activeTeam: null, modifiers: {}, buzzed: null,
  deadline: null, isPaused: false, hostName: '', pickerTeam: null, revealedAnswer: '',
});

function openPlaylistDb() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(PLAYLIST_DB, 1);
    request.onupgradeneeded = () => {
      if (!request.result.objectStoreNames.contains('playlists')) request.result.createObjectStore('playlists', { keyPath: 'id' });
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function getSavedPlaylists() {
  const db = await openPlaylistDb();
  try {
    return await new Promise((resolve, reject) => {
      const request = db.transaction('playlists', 'readonly').objectStore('playlists').getAll();
      request.onsuccess = () => resolve(request.result.sort((first, second) => second.savedAt - first.savedAt));
      request.onerror = () => reject(request.error);
    });
  } finally { db.close(); }
}

async function writeSavedPlaylist(playlist) {
  const db = await openPlaylistDb();
  try {
    await new Promise((resolve, reject) => {
      const transaction = db.transaction('playlists', 'readwrite');
      transaction.objectStore('playlists').put(playlist);
      transaction.oncomplete = resolve;
      transaction.onerror = () => reject(transaction.error);
      transaction.onabort = () => reject(transaction.error);
    });
  } finally { db.close(); }
}

async function deleteSavedPlaylist(id) {
  const db = await openPlaylistDb();
  try {
    await new Promise((resolve, reject) => {
      const transaction = db.transaction('playlists', 'readwrite');
      transaction.objectStore('playlists').delete(id);
      transaction.oncomplete = resolve;
      transaction.onerror = () => reject(transaction.error);
      transaction.onabort = () => reject(transaction.error);
    });
  } finally { db.close(); }
}

function getYoutubeId(input) {
  try {
    const url = new URL(input);
    if (url.hostname.includes('youtu.be')) return url.pathname.slice(1).split('/')[0];
    if (url.hostname.includes('youtube.com')) return url.searchParams.get('v') || url.pathname.split('/').filter(Boolean).at(-1);
  } catch { return ''; }
  return '';
}

async function createReversedAudioUrl(file) {
  const AudioContextClass = window.AudioContext || window.webkitAudioContext;
  if (!AudioContextClass) return null;
  const context = new AudioContextClass();
  try {
    const source = await context.decodeAudioData(await file.arrayBuffer());
    const channels = source.numberOfChannels;
    const bytesPerSample = 2;
    const dataSize = source.length * channels * bytesPerSample;
    const wav = new ArrayBuffer(44 + dataSize);
    const view = new DataView(wav);
    const writeText = (offset, text) => [...text].forEach((character, index) => view.setUint8(offset + index, character.charCodeAt(0)));
    writeText(0, 'RIFF'); view.setUint32(4, 36 + dataSize, true); writeText(8, 'WAVE');
    writeText(12, 'fmt '); view.setUint32(16, 16, true); view.setUint16(20, 1, true);
    view.setUint16(22, channels, true); view.setUint32(24, source.sampleRate, true);
    view.setUint32(28, source.sampleRate * channels * bytesPerSample, true);
    view.setUint16(32, channels * bytesPerSample, true); view.setUint16(34, 16, true);
    writeText(36, 'data'); view.setUint32(40, dataSize, true);
    let offset = 44;
    for (let frame = source.length - 1; frame >= 0; frame -= 1) {
      for (let channel = 0; channel < channels; channel += 1) {
        const sample = Math.max(-1, Math.min(1, source.getChannelData(channel)[frame]));
        view.setInt16(offset, sample < 0 ? sample * 0x8000 : sample * 0x7fff, true);
        offset += bytesPerSample;
      }
    }
    return URL.createObjectURL(new Blob([wav], { type: 'audio/wav' }));
  } catch {
    return null;
  } finally {
    await context.close();
  }
}

function App() {
  const [screen, setScreen] = useState('home');
  const [game, setGame] = useState(null);
  const [role, setRole] = useState('');
  const [myId, setMyId] = useState('');
  const [myName, setMyName] = useState('');
  const [roomCode, setRoomCode] = useState('');
  const [hostPeer, setHostPeer] = useState(null);
  const [connections, setConnections] = useState({});
  const [clientConn, setClientConn] = useState(null);
  const [privateTrack, setPrivateTrack] = useState(null);
  const [nameInput, setNameInput] = useState('');
  const [joinCode, setJoinCode] = useState('');
  const [teamCount, setTeamCount] = useState(2);
  const [shufflePlaylist, setShufflePlaylist] = useState(false);
  const [draftTitle, setDraftTitle] = useState('');
  const [draftTracks, setDraftTracks] = useState([]);
  const [savedPlaylists, setSavedPlaylists] = useState([]);
  const [showSavedPlaylists, setShowSavedPlaylists] = useState(false);
  const [isSavingPlaylist, setIsSavingPlaylist] = useState(false);
  const [trackName, setTrackName] = useState('');
  const [trackAnswer, setTrackAnswer] = useState('');
  const [trackUrl, setTrackUrl] = useState('');
  const [fileInput, setFileInput] = useState(null);
  const [sourceMode, setSourceMode] = useState('youtube');
  const [youtubeStart, setYoutubeStart] = useState(0);
  const [hostVolume, setHostVolume] = useState(65);
  const [notice, setNotice] = useState('');
  const [secondsLeft, setSecondsLeft] = useState(null);
  const [selectedModifier, setSelectedModifier] = useState('normal');
  const mediaRef = useRef(null);
  const peersRef = useRef({});
  const gameRef = useRef(game);
  const clientConnRef = useRef(null);
  const roleRef = useRef(role);
  const hostPeerRef = useRef(hostPeer);
  const connectionsRef = useRef(connections);
  const mediaRoundRef = useRef(null);
  const mediaRemainingRef = useRef(0);
  const mediaRunStartedRef = useRef(null);

  useEffect(() => { gameRef.current = game; }, [game]);
  useEffect(() => { roleRef.current = role; }, [role]);
  useEffect(() => { hostPeerRef.current = hostPeer; }, [hostPeer]);
  useEffect(() => { connectionsRef.current = connections; }, [connections]);
  useEffect(() => { clientConnRef.current = clientConn; }, [clientConn]);

  useEffect(() => {
    let active = true;
    getSavedPlaylists().then((items) => { if (active) setSavedPlaylists(items); }).catch(() => {});
    return () => { active = false; };
  }, []);

  const tell = (message) => {
    setNotice(message);
    window.clearTimeout(tell.timer);
    tell.timer = window.setTimeout(() => setNotice(''), 3500);
  };

  const broadcast = (nextGame = gameRef.current) => {
    if (!nextGame) return;
    setGame(nextGame);
    gameRef.current = nextGame;
    Object.entries(connectionsRef.current).forEach(([peerId, conn]) => {
      if (!conn.open) return;
      const player = nextGame.players.find((item) => item.id === peerId);
      const secret = nextGame.phase === 'briefing' && player && player.team === nextGame.pickerTeam && nextGame.teams.find((team) => team.id === nextGame.pickerTeam)?.captainId === peerId
        ? { answer: nextGame.tracks[nextGame.round]?.answer, title: nextGame.tracks[nextGame.round]?.title }
        : null;
      conn.send({ type: 'state', game: { ...nextGame, tracks: nextGame.tracks.map(({ file, objectUrl, reverseObjectUrl, answer, title, ...track }, index) => ({ ...track, title: `Morceau ${String(index + 1).padStart(2, '0')}` })) }, privateTrack: secret });
    });
  };

  const sendClient = (message) => clientConnRef.current?.open && clientConnRef.current.send(message);

  const updatePlayer = (peerId, patch) => {
    const current = gameRef.current;
    if (!current) return;
    const next = { ...current, players: current.players.map((player) => player.id === peerId ? { ...player, ...patch } : player) };
    broadcast(next);
  };

  const addPlayer = (conn, playerName) => {
    const current = gameRef.current;
    if (!current || current.phase !== 'lobby') {
      conn.send({ type: 'error', text: 'La partie a déjà commencé.' });
      conn.close();
      return;
    }
    const player = { id: conn.peer, name: playerName.trim().slice(0, 20) || 'Joueur', team: 1, isHost: false };
    const next = { ...current, players: [...current.players.filter((item) => item.id !== player.id), player] };
    setConnections((previous) => {
      const updated = { ...previous, [conn.peer]: conn };
      connectionsRef.current = updated;
      return updated;
    });
    conn.send({ type: 'welcome', id: conn.peer });
    broadcast(next);
  };

  const hostAction = (action, payload = {}) => {
    const current = gameRef.current;
    if (!current) return;
    let next = { ...current };
    if (action === 'team') {
      next.players = current.players.map((player) => player.id === payload.id ? { ...player, team: payload.team } : player);
      next.teams = current.teams.map((team) => team.captainId === payload.id ? { ...team, captainId: null } : team);
    } else if (action === 'captain') {
      next.teams = current.teams.map((team) => ({ ...team, captainId: team.id === payload.team ? payload.id : team.captainId === payload.id ? null : team.captainId }));
    } else if (action === 'next') {
      if (!['lobby', 'scored'].includes(current.phase)) return;
      const round = current.round + 1;
      if (round >= current.tracks.length) { next.phase = 'finished'; }
      else {
        const pickerTeam = current.teams[round % current.teams.length]?.id || current.teams[0]?.id;
        const pickerIndex = current.teams.findIndex((team) => team.id === pickerTeam);
        const playingTeam = current.teams[(pickerIndex + 1) % current.teams.length]?.id || pickerTeam;
        next.phase = 'briefing'; next.round = round; next.pickerTeam = pickerTeam; next.activeTeam = playingTeam; next.buzzed = null; next.modifiers = {}; next.isPaused = false; next.revealedAnswer = '';
      }
    } else if (action === 'modifier') {
      if (current.phase !== 'briefing' || payload.team !== current.pickerTeam || !MODIFIERS.some((modifier) => modifier.id === payload.modifier)) return;
      next.modifiers = { [current.activeTeam]: payload.modifier };
    } else if (action === 'launch') {
      if (current.phase !== 'briefing' || !current.teams.find((team) => team.id === current.pickerTeam)?.captainId || !current.modifiers[current.activeTeam]) return;
      next.phase = 'playing';
      next.isPaused = false;
    } else if (action === 'buzz') {
      if (current.phase !== 'playing') return;
      const player = current.players.find((item) => item.id === payload.id);
      const pickerCaptainId = current.teams.find((item) => item.id === current.pickerTeam)?.captainId;
      if (!player || player.id === pickerCaptainId) return;
      next.phase = 'answer'; next.activeTeam = player.team; next.buzzed = player.id; next.deadline = Date.now() + 3000; next.isPaused = true;
    } else if (action === 'correct') {
      const modifier = current.modifiers[current.activeTeam];
      const points = pointsFor(modifier);
      next.teams = current.teams.map((team) => team.id === current.activeTeam ? { ...team, score: team.score + points } : team);
      next.phase = 'scored'; next.deadline = null; next.revealedAnswer = current.tracks[current.round]?.answer || '';
    } else if (action === 'pass') {
      if (current.modifiers[current.activeTeam] === 'minus') {
        next.teams = current.teams.map((team) => team.id === current.activeTeam ? { ...team, score: Math.max(0, team.score - 1) } : team);
      }
      const activeIndex = current.teams.findIndex((team) => team.id === current.activeTeam);
      const nextTeam = current.teams[(activeIndex + 1) % current.teams.length]?.id || current.activeTeam;
      next.phase = 'playing'; next.activeTeam = nextTeam; next.buzzed = null; next.deadline = null; next.isPaused = false;
    } else if (action === 'pause') {
      next.isPaused = !current.isPaused;
    } else if (action === 'resume') {
      next.phase = 'playing'; next.activeTeam = null; next.buzzed = null; next.deadline = null; next.isPaused = false;
    } else if (action === 'reset') {
      next = { ...current, phase: 'lobby', round: -1, activeTeam: null, pickerTeam: null, modifiers: {}, revealedAnswer: '', buzzed: null, deadline: null, isPaused: false, teams: current.teams.map((team) => ({ ...team, score: 0 })) };
    }
    broadcast(next);
  };

  const clientAction = (action, payload = {}) => {
    if (roleRef.current === 'host') hostAction(action, { ...payload, id: payload.id || myId });
    else sendClient({ type: 'action', action, payload: { ...payload, id: payload.id || myId } });
  };

  const hostSession = async () => {
    if (!draftTracks.length) { tell('Ajoute au moins un morceau avant de lancer.'); return; }
    const code = makeCode();
    const peer = new Peer(`blindroom-${code.toLowerCase()}`);
    setNotice('Ouverture du salon…');
    peer.on('open', () => {
      const hostId = peer.id;
      const hostName = nameInput.trim() || 'Hôte';
      const tracks = [...draftTracks];
      if (shufflePlaylist) {
        for (let index = tracks.length - 1; index > 0; index -= 1) {
          const randomIndex = Math.floor(Math.random() * (index + 1));
          [tracks[index], tracks[randomIndex]] = [tracks[randomIndex], tracks[index]];
        }
      }
      const nextGame = { ...emptyGame(teamCount), title: draftTitle.trim() || 'Blind test sans titre', tracks, hostName };
      setHostPeer(peer); setRole('host'); setMyId(hostId); setMyName(hostName); setRoomCode(code); setGame(nextGame); gameRef.current = nextGame; setScreen('lobby'); setNotice('');
    });
    peer.on('connection', (conn) => {
      conn.on('data', (data) => {
        if (data.type === 'join') addPlayer(conn, data.name);
        if (data.type === 'action') {
          const payload = data.payload || {};
          const player = gameRef.current?.players.find((item) => item.id === conn.peer);
          if (data.action === 'team' && payload.id === conn.peer && gameRef.current?.phase === 'lobby') hostAction(data.action, payload);
          if (data.action === 'buzz' && payload.id === conn.peer) hostAction(data.action, payload);
          if (data.action === 'modifier' && player && payload.team === gameRef.current?.pickerTeam && player.team === gameRef.current?.pickerTeam && gameRef.current?.teams.find((item) => item.id === gameRef.current?.pickerTeam)?.captainId === conn.peer) hostAction(data.action, payload);
        }
      });
      conn.on('close', () => {
        const curr = gameRef.current;
        if (!curr) return;
        const next = { ...curr, players: curr.players.filter((player) => player.id !== conn.peer), teams: curr.teams.map((team) => team.captainId === conn.peer ? { ...team, captainId: null } : team) };
        setConnections((old) => { const updated = { ...old }; delete updated[conn.peer]; connectionsRef.current = updated; return updated; });
        broadcast(next);
      });
    });
    peer.on('error', (error) => { tell(error.type === 'unavailable-id' ? 'Code déjà pris, réessaie.' : 'Connexion au salon impossible. Vérifie ton réseau puis réessaie.'); peer.destroy(); });
  };

  const joinSession = () => {
    const normalized = joinCode.trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
    if (normalized.length < 4 || !nameInput.trim()) { tell('Entre ton prénom et le code du salon.'); return; }
    const peer = new Peer();
    peer.on('open', () => {
      const conn = peer.connect(`blindroom-${normalized.toLowerCase()}`, { reliable: true });
      conn.on('open', () => { setClientConn(conn); clientConnRef.current = conn; setRole('player'); setMyId(peer.id); setMyName(nameInput.trim()); setRoomCode(normalized); conn.send({ type: 'join', name: nameInput.trim() }); setScreen('lobby'); });
      conn.on('data', (data) => {
        if (data.type === 'state') { setGame(data.game); gameRef.current = data.game; setPrivateTrack(data.privateTrack); }
        if (data.type === 'error') { tell(data.text); setScreen('home'); peer.destroy(); }
      });
      conn.on('error', (error) => {
        const message = error.type === 'peer-unavailable'
          ? 'Salon introuvable. Vérifie le code et laisse le salon ouvert sur le PC.'
          : error.type === 'webrtc'
            ? 'Connexion directe impossible (WebRTC). Le réseau du téléphone bloque probablement la connexion; un relais TURN est nécessaire.'
            : `Échec de connexion PeerJS (${error.type || 'inconnue'}). Vérifie le réseau et réessaie.`;
        tell(message); setScreen('home'); peer.destroy();
      });
    });
  };

  const addTrack = async () => {
    if (!trackAnswer.trim()) { tell('Renseigne la réponse avant d’ajouter le morceau.'); return; }
    if (sourceMode === 'youtube') {
      const videoId = getYoutubeId(trackUrl);
      if (!videoId) { tell('Le lien YouTube ne semble pas valide.'); return; }
      setDraftTracks((previous) => [...previous, { id: crypto.randomUUID(), title: trackName.trim() || 'Morceau YouTube', answer: trackAnswer.trim(), kind: 'youtube', videoId }]);
    } else {
      if (!fileInput) { tell('Choisis un fichier audio ou vidéo.'); return; }
      const selectedFile = fileInput;
      const objectUrl = URL.createObjectURL(selectedFile);
      const isVideo = selectedFile.type.startsWith('video/');
      const reverseObjectUrl = !isVideo ? await createReversedAudioUrl(selectedFile) : null;
      setDraftTracks((previous) => [...previous, { id: crypto.randomUUID(), title: trackName.trim() || selectedFile.name, answer: trackAnswer.trim(), kind: 'file', objectUrl, reverseObjectUrl, file: selectedFile, fileName: selectedFile.name, fileType: selectedFile.type, isVideo }]);
      if (!isVideo && !reverseObjectUrl) tell('Le fichier est ajouté; ce format ne permet pas la lecture inversée.');
    }
    setTrackName(''); setTrackAnswer(''); setTrackUrl(''); setFileInput(null);
    const picker = document.getElementById('media-file'); if (picker) picker.value = '';
  };

  const savePlaylist = async () => {
    if (!draftTracks.length || isSavingPlaylist) return;
    setIsSavingPlaylist(true);
    try {
      const playlist = {
        id: crypto.randomUUID(), name: draftTitle.trim() || `Playlist du ${new Date().toLocaleDateString('fr-FR')}`,
        teamCount, shufflePlaylist, savedAt: Date.now(),
        tracks: draftTracks.map(({ objectUrl, reverseObjectUrl, ...track }) => track),
      };
      await writeSavedPlaylist(playlist);
      setSavedPlaylists((previous) => [playlist, ...previous]);
      setShowSavedPlaylists(true);
      tell('Playlist enregistrée sur cet appareil.');
    } catch {
      tell('Impossible d’enregistrer la playlist. Vérifie l’espace de stockage du navigateur.');
    } finally { setIsSavingPlaylist(false); }
  };

  const exportPlaylistFile = async (playlist = null) => {
    const source = playlist || { name: draftTitle.trim() || 'Playlist Blindroom', tracks: draftTracks, teamCount, shufflePlaylist };
    if (!source.tracks.length) { tell('Ajoute au moins un morceau avant l’export.'); return; }
    try {
      const entries = {};
      const tracks = [];
      for (const [index, track] of source.tracks.entries()) {
        const { file, objectUrl, reverseObjectUrl, ...metadata } = track;
        if (track.kind === 'file') {
          if (!file) throw new Error('Fichier média manquant.');
          const safeName = (track.fileName || file.name || `media-${index + 1}`).replace(/[^a-zA-Z0-9._-]/g, '_');
          const filePath = `media/${String(index + 1).padStart(2, '0')}-${safeName}`;
          entries[filePath] = new Uint8Array(await file.arrayBuffer());
          tracks.push({ ...metadata, filePath, fileName: track.fileName || file.name, fileType: track.fileType || file.type });
        } else tracks.push(metadata);
      }
      entries['playlist.json'] = strToU8(JSON.stringify({ format: 'blindroom-playlist', version: 1, name: source.name, teamCount: source.teamCount || 2, shufflePlaylist: !!source.shufflePlaylist, tracks }, null, 2));
      const archive = zipSync(entries, { level: 6 });
      const url = URL.createObjectURL(new Blob([archive], { type: 'application/zip' }));
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = `${source.name.replace(/[^a-zA-Z0-9_-]/g, '-').replace(/-+/g, '-').slice(0, 60) || 'playlist'}.blindroom`;
      document.body.appendChild(anchor); anchor.click(); anchor.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
      tell('Fichier .blindroom téléchargé.');
    } catch (error) {
      tell(error instanceof Error ? error.message : 'Impossible d’exporter cette playlist.');
    }
  };

  const importPlaylistFile = async (file) => {
    if (!file) return;
    try {
      const entries = unzipSync(new Uint8Array(await file.arrayBuffer()));
      if (!entries['playlist.json']) throw new Error('Ce fichier ne contient pas de playlist Blindroom.');
      const manifest = JSON.parse(strFromU8(entries['playlist.json']));
      if (manifest.format !== 'blindroom-playlist' || manifest.version !== 1 || !Array.isArray(manifest.tracks)) throw new Error('Format de playlist non reconnu.');
      const tracks = await Promise.all(manifest.tracks.map(async (track) => {
        if (track.kind !== 'file') return track;
        const bytes = entries[track.filePath];
        if (!bytes) throw new Error(`Média introuvable : ${track.fileName || track.title}.`);
        const importedFile = new File([bytes], track.fileName || 'media', { type: track.fileType || '' });
        const objectUrl = URL.createObjectURL(importedFile);
        const reverseObjectUrl = track.isVideo ? null : await createReversedAudioUrl(importedFile);
        const { filePath, ...metadata } = track;
        return { ...metadata, file: importedFile, objectUrl, reverseObjectUrl };
      }));
      setDraftTitle(String(manifest.name || 'Playlist importée').slice(0, 54));
      setDraftTracks(tracks);
      setTeamCount(Math.min(4, Math.max(2, Number(manifest.teamCount) || 2)));
      setShufflePlaylist(!!manifest.shufflePlaylist);
      setShowSavedPlaylists(false);
      tell('Playlist importée. Tu peux la modifier ou l’enregistrer ici.');
    } catch (error) {
      tell(error instanceof Error ? error.message : 'Impossible d’importer ce fichier.');
    }
  };

  const loadPlaylist = async (playlist) => {
    try {
      const tracks = await Promise.all(playlist.tracks.map(async (track) => {
        if (track.kind !== 'file' || !track.file) return track;
        const objectUrl = URL.createObjectURL(track.file);
        const reverseObjectUrl = track.isVideo ? null : await createReversedAudioUrl(track.file);
        return { ...track, objectUrl, reverseObjectUrl };
      }));
      setDraftTitle(playlist.name); setDraftTracks(tracks); setTeamCount(playlist.teamCount || 2); setShufflePlaylist(!!playlist.shufflePlaylist); setShowSavedPlaylists(false);
      tell('Playlist rechargée.');
    } catch {
      tell('Impossible de recharger cette playlist.');
    }
  };

  const removePlaylist = async (id) => {
    try {
      await deleteSavedPlaylist(id);
      setSavedPlaylists((previous) => previous.filter((playlist) => playlist.id !== id));
      tell('Playlist supprimée.');
    } catch { tell('Impossible de supprimer cette playlist.'); }
  };

  const currentTrack = game?.tracks?.[game.round];
  const mediaSource = currentTrack?.kind === 'file' ? (Object.values(game?.modifiers || {}).includes('reverse') ? currentTrack.reverseObjectUrl : currentTrack.objectUrl) : null;
  const ytEmbed = currentTrack?.kind === 'youtube' ? `https://www.youtube-nocookie.com/embed/${currentTrack.videoId}?autoplay=0&controls=0&rel=0&enablejsapi=1&start=${youtubeStart}` : null;

  useEffect(() => {
    if (currentTrack?.kind === 'youtube' && game?.phase === 'briefing') setYoutubeStart(Math.floor(10 + Math.random() * 31));
  }, [game?.round, currentTrack?.id]);

  useEffect(() => {
    if (mediaRef.current) mediaRef.current.volume = hostVolume / 100;
  }, [hostVolume, game?.round]);

  useEffect(() => {
    if (!game || role !== 'host' || !currentTrack) return;
    const node = mediaRef.current;
    if (!node || currentTrack.kind !== 'file') return;
    let clipTimer;
    let metadataHandler;
    const playing = game.phase === 'playing' && !game.isPaused;
    if (!playing) {
      node.pause();
      if (mediaRunStartedRef.current !== null) {
        mediaRemainingRef.current = Math.max(0, mediaRemainingRef.current - (Date.now() - mediaRunStartedRef.current));
        mediaRunStartedRef.current = null;
      }
      return;
    }

    const isNewRound = mediaRoundRef.current !== game.round;
    if (isNewRound) mediaRemainingRef.current = clipLimitFor(Object.values(game.modifiers)) * 1000;
    const beginPlayback = () => {
      if (mediaRoundRef.current !== game.round) {
        const duration = Number.isFinite(node.duration) ? Math.max(0, node.duration) : 0;
        const latestStart = Math.max(0, duration - Math.min(15, duration));
        const firstStart = Math.min(5, latestStart);
        node.currentTime = firstStart + Math.random() * Math.max(0, latestStart - firstStart);
        mediaRoundRef.current = game.round;
      }
      const effects = Object.values(game.modifiers);
      node.playbackRate = effects.includes('fast') ? 1.5 : effects.includes('slow') ? 0.5 : 1;
      mediaRunStartedRef.current = Date.now();
      node.play().catch(() => tell('Le navigateur a bloqué la lecture. Vérifie le son sur l’appareil hôte.'));
      clipTimer = window.setTimeout(() => {
        node.pause();
        mediaRunStartedRef.current = null;
        mediaRemainingRef.current = 0;
      }, mediaRemainingRef.current);
    };

    if (node.readyState >= 1) beginPlayback();
    else {
      metadataHandler = beginPlayback;
      node.addEventListener('loadedmetadata', metadataHandler, { once: true });
    }
    return () => {
      window.clearTimeout(clipTimer);
      if (metadataHandler) node.removeEventListener('loadedmetadata', metadataHandler);
      if (mediaRunStartedRef.current !== null) {
        mediaRemainingRef.current = Math.max(0, mediaRemainingRef.current - (Date.now() - mediaRunStartedRef.current));
        mediaRunStartedRef.current = null;
      }
    };
  }, [game?.phase, game?.round, game?.isPaused]);

  useEffect(() => {
    if (game?.phase !== 'answer' || !game.deadline) { setSecondsLeft(null); return; }
    const tick = () => setSecondsLeft(Math.max(0, Math.ceil((game.deadline - Date.now()) / 1000)));
    tick();
    const timer = window.setInterval(tick, 100);
    return () => window.clearInterval(timer);
  }, [game?.phase, game?.deadline]);

  const teamColor = (teamId) => TEAM_COLORS[(teamId - 1) % TEAM_COLORS.length];
  const isCaptain = !!game?.teams?.some((team) => team.captainId === myId);
  const myTeam = game?.players?.find((player) => player.id === myId)?.team;
  const captainTeam = game?.teams?.find((team) => team.captainId === myId)?.id;
  const isHost = role === 'host';

  const startView = () => {
    setDraftTitle(''); setDraftTracks([]); setNameInput(''); setScreen('create');
  };

  const startDemo = () => {
    const demoNames = ['Maya', 'Noé', 'Lina', 'Eliott', 'Inès', 'Sacha'];
    const demoGame = emptyGame(2);
    demoGame.title = 'Démo express · 6 joueurs';
    demoGame.hostName = 'MJ démo';
    demoGame.demoMode = true;
    demoGame.players = demoNames.map((name, index) => ({ id: `demo-player-${index + 1}`, name, team: Math.floor(index / 3) + 1, isHost: false }));
    demoGame.teams = demoGame.teams.map((team, index) => ({ ...team, captainId: `demo-player-${index * 3 + 1}` }));
    demoGame.tracks = [
      { id: 'demo-track-1', title: 'Piste démo 01', answer: 'Rick Astley — Never Gonna Give You Up', kind: 'youtube', videoId: 'dQw4w9WgXcQ' },
      { id: 'demo-track-2', title: 'Piste démo 02', answer: 'Luis Fonsi — Despacito', kind: 'youtube', videoId: 'kJQP7kiw5Fk' },
    ];
    setGame(demoGame); gameRef.current = demoGame; setRole('host'); setMyId('demo-host'); setMyName(demoGame.hostName); setRoomCode('DEMO6'); setScreen('lobby');
  };

  const playerCard = (player) => {
    const team = game.teams.find((item) => item.id === player.team);
    const captain = team?.captainId === player.id;
    return <div className="player-row" key={player.id}>
      <span className="player-avatar" style={{ '--team-color': teamColor(player.team) }}>{player.name.slice(0, 1).toUpperCase()}</span>
      <div className="player-info"><strong>{player.name}{player.isHost && <span className="host-tag">HÔTE</span>}</strong><small>{team?.name || 'Sans équipe'}{captain ? ' · capitaine' : ''}</small></div>
      {isHost && game.phase === 'lobby' && <div className="player-actions">
        {!player.isHost && <select aria-label={`Équipe de ${player.name}`} value={player.team} onChange={(event) => hostAction('team', { id: player.id, team: Number(event.target.value) })}>
          {game.teams.map((item) => <option value={item.id} key={item.id}>{item.name}</option>)}
        </select>}
        <button className={`icon-button ${captain ? 'is-captain' : ''}`} title={captain ? 'Retirer capitaine' : 'Désigner capitaine'} aria-label={captain ? 'Retirer capitaine' : 'Désigner capitaine'} onClick={() => hostAction('captain', { id: player.id, team: player.team })}>♛</button>
      </div>}
    </div>;
  };

  return <div className="app-shell">
    <header className="topbar">
      <button className="wordmark" onClick={() => { if (!game) setScreen('home'); }} aria-label="Blindroom accueil"><span className="logo-mark">B<span>•</span></span><span>BLINDROOM</span></button>
      <div className="topbar-right"><span className="live-dot" />SON &amp; COMPAGNIE <span className="topbar-divider">/</span><span className="topbar-date">ÉDITION 001</span></div>
    </header>

    {screen === 'home' && <main className="home-screen">
      <section className="home-hero">
        <div className="hero-copy"><span className="eyebrow"><span className="eyebrow-line" /> LE JEU QUI RESTE EN TÊTE</span><h1>Le son part.<br /><em>Qui trouve ?</em></h1><p>Monte ton blind test, rassemble les équipes et laisse les premières notes faire le reste.</p>
          <div className="hero-actions"><button className="button button-dark" onClick={startView}><span>+</span> CRÉER UN BLIND TEST</button><button className="button button-outline" onClick={() => { setNameInput(''); setScreen('join'); }}>REJOINDRE UN SALON <span>↗</span></button><button className="button demo-link" onClick={startDemo}>PARTIE DÉMO · 6 JOUEURS <span>↗</span></button></div>
        </div>
        <div className="hero-art" aria-label="Illustration de vinyle en rotation"><div className="art-label">FACE<br /><b>A</b></div><div className="record record-one"><i /><b>BR<br />01</b></div><div className="record record-two"><i /></div><div className="tone-arm"><span /></div><div className="hero-art-caption">PLAY IT LOUD<br /><b>EST. TON SALON</b></div><span className="art-star">✳</span></div>
        <div className="hero-index"><span>01 — 04</span><span>UN TÉLÉPHONE PAR JOUEUR</span><span>↓</span></div>
      </section>
      <section className="home-lower"><div className="lower-heading"><span className="eyebrow">UNE SALLE, TOUT LE MONDE</span><h2>À toi de jouer le<br />premier morceau.</h2></div><div className="lower-steps"><div><b>01</b><strong>Compose ta playlist</strong><span>YouTube ou fichiers locaux, c’est toi qui choisis.</span></div><div><b>02</b><strong>Fais entrer les équipes</strong><span>Un code, un prénom, et le salon est complet.</span></div><div><b>03</b><strong>Attrape le buzzer</strong><span>Trois secondes pour défendre ton équipe.</span></div></div></section>
    </main>}

    {screen === 'create' && <main className="work-screen create-screen">
      <div className="page-heading"><button className="back-link" onClick={() => setScreen('home')}>← RETOUR</button><span className="eyebrow">NOUVEAU SALON · 01</span><h1>Prépare ta<br /><em>playlist.</em></h1><p>Elle reste privée sur cet appareil jusqu’à l’ouverture du salon.</p></div>
      <div className="creator-layout"><section className="creator-form">
        <div className="playlist-library-bar"><button className="button button-outline" aria-expanded={showSavedPlaylists} onClick={() => setShowSavedPlaylists((open) => !open)}>MES PLAYLISTS · {savedPlaylists.length} <span>{showSavedPlaylists ? '−' : '↓'}</span></button>{draftTracks.length > 0 && <><button className="button export-playlist-button" onClick={() => exportPlaylistFile()}>EXPORTER FICHIER <span>↓</span></button><button className="button save-playlist-button" disabled={isSavingPlaylist} onClick={savePlaylist}>{isSavingPlaylist ? 'ENREGISTREMENT…' : 'ENREGISTRER ICI'} <span>＋</span></button></>}<label className="button import-playlist-button">IMPORTER FICHIER <span>↑</span><input type="file" accept=".blindroom,.zip,application/zip" onChange={(event) => { importPlaylistFile(event.target.files?.[0]); event.target.value = ''; }} /></label></div>
        {showSavedPlaylists && <section className="saved-playlist-library"><div className="saved-library-heading"><span className="field-label">ENREGISTRÉES SUR CET APPAREIL</span><button className="icon-button" aria-label="Fermer la bibliothèque" onClick={() => setShowSavedPlaylists(false)}>×</button></div>{savedPlaylists.length === 0 ? <p className="empty-library">Aucune playlist enregistrée pour le moment.</p> : savedPlaylists.map((playlist) => <div className="saved-playlist-row" key={playlist.id}><div className="saved-playlist-info"><strong>{playlist.name}</strong><small>{playlist.tracks.length} morceau{playlist.tracks.length > 1 ? 'x' : ''} · {new Date(playlist.savedAt).toLocaleDateString('fr-FR')}</small></div><button className="button load-playlist-button" onClick={() => loadPlaylist(playlist)}>CHARGER <span>↗</span></button><button className="button export-saved-button" onClick={() => exportPlaylistFile(playlist)} title={`Exporter ${playlist.name}`}>EXPORT</button><button className="icon-button delete-playlist-button" title="Supprimer" aria-label={`Supprimer ${playlist.name}`} onClick={() => removePlaylist(playlist.id)}>×</button></div>)}</section>}
        <label className="field-label" htmlFor="test-title">NOM DU BLIND TEST</label><input id="test-title" className="text-input title-input" value={draftTitle} onChange={(event) => setDraftTitle(event.target.value)} placeholder="Ex. Les tubes qui piquent" maxLength={54} />
        <div className="form-section-title"><span>LES MORCEAUX</span><span className="track-count">{String(draftTracks.length).padStart(2, '0')} AJOUTÉ{draftTracks.length > 1 ? 'S' : ''}</span></div>
        <div className="source-toggle"><button className={sourceMode === 'youtube' ? 'selected' : ''} onClick={() => setSourceMode('youtube')}><span>▶</span> YouTube</button><button className={sourceMode === 'file' ? 'selected' : ''} onClick={() => setSourceMode('file')}><span>↑</span> Fichier audio / vidéo</button></div>
        <div className="track-fields">
          <label className="field-label" htmlFor="track-answer">RÉPONSE ATTENDUE</label><input id="track-answer" className="text-input" value={trackAnswer} onChange={(event) => setTrackAnswer(event.target.value)} placeholder="Artiste — titre" />
          <label className="field-label" htmlFor="track-name">NOM AFFICHÉ (FACULTATIF)</label><input id="track-name" className="text-input" value={trackName} onChange={(event) => setTrackName(event.target.value)} placeholder="Ex. Piste 1" />
          {sourceMode === 'youtube' ? <><label className="field-label" htmlFor="track-url">LIEN YOUTUBE</label><input id="track-url" className="text-input" value={trackUrl} onChange={(event) => setTrackUrl(event.target.value)} placeholder="https://youtube.com/watch?v=…" /></> : <><label className="field-label" htmlFor="media-file">FICHIER À LIRE SUR L’ORDINATEUR HÔTE</label><input id="media-file" className="file-input" type="file" accept="audio/*,video/mp4,video/webm" onChange={(event) => setFileInput(event.target.files?.[0] || null)} /><small className="field-hint">MP3, MP4, WAV, OGG… Le fichier ne quitte pas cet appareil.</small></>}
          <button className="button button-add" onClick={addTrack}>AJOUTER À LA PLAYLIST <span>+</span></button>
        </div>
        {draftTracks.length > 0 && <div className="draft-track-list">{draftTracks.map((track, index) => <div className="draft-track" key={track.id}><span className="track-number">{String(index + 1).padStart(2, '0')}</span><div><strong>{track.title}</strong><small>{track.answer}</small></div><span className="track-kind">{track.kind === 'youtube' ? 'YT' : 'FICHIER'}</span><button className="remove-track" aria-label={`Supprimer ${track.title}`} onClick={() => setDraftTracks((items) => items.filter((item) => item.id !== track.id))}>×</button></div>)}</div>}
        <label className="shuffle-toggle"><input type="checkbox" checked={shufflePlaylist} onChange={(event) => setShufflePlaylist(event.target.checked)} /><span>Mélanger la playlist au lancement</span></label>
        <div className="team-count-control"><div><label className="field-label">NOMBRE D’ÉQUIPES</label><small>Tu pourras placer les joueurs dans le salon.</small></div><div className="stepper"><button aria-label="Moins d’équipes" disabled={teamCount <= 2} onClick={() => setTeamCount((count) => Math.max(2, count - 1))}>−</button><strong>{teamCount}</strong><button aria-label="Plus d’équipes" disabled={teamCount >= 4} onClick={() => setTeamCount((count) => Math.min(4, count + 1))}>+</button></div></div>
        <label className="field-label" htmlFor="host-name">TON NOM DANS LE SALON</label><input id="host-name" className="text-input" value={nameInput} onChange={(event) => setNameInput(event.target.value)} placeholder="Le maître du son" maxLength={20} />
        <button className="button button-dark create-submit" onClick={hostSession}>OUVRIR LE SALON <span>↗</span></button>
      </section><aside className="creator-aside"><div className="aside-sticker">PLAY<br /><b>LOUD</b></div><span className="eyebrow">TA SALLE, TES RÈGLES</span><h2>Les réponses<br />restent chez toi.</h2><p>Les morceaux et les solutions sont gardés sur l’appareil qui héberge. Les autres ne voient que leur équipe, le buzzer et le score.</p><div className="aside-rule" /><span className="aside-foot">MODE HÔTE · {teamCount} ÉQUIPES</span></aside></div>
    </main>}

    {screen === 'join' && <main className="join-screen"><button className="back-link" onClick={() => setScreen('home')}>← RETOUR</button><span className="eyebrow">ENTRÉE LIBRE · JOUEUR</span><h1>La bonne<br /><em>fréquence.</em></h1><div className="join-form"><label className="field-label" htmlFor="join-name">TON NOM</label><input id="join-name" autoFocus className="text-input" value={nameInput} onChange={(event) => setNameInput(event.target.value)} placeholder="Comment on t’appelle ?" maxLength={20} /><label className="field-label" htmlFor="join-code">CODE DU SALON</label><input id="join-code" className="text-input code-input" value={joinCode} onChange={(event) => setJoinCode(event.target.value.toUpperCase())} placeholder="A B C 1 2" maxLength={8} /><button className="button button-dark" onClick={joinSession}>ENTRER DANS LE SALON <span>↗</span></button><span className="join-footnote">Le code est affiché par la personne qui héberge.</span></div></main>}

    {screen === 'lobby' && game && <main className="room-screen">
      <div className="room-topline"><div><span className="eyebrow">{game.phase === 'lobby' ? 'SALON EN ATTENTE' : 'PARTIE EN COURS'}</span><h1>{game.title}</h1></div><div className="room-code"><span>CODE DU SALON</span><strong>{roomCode}</strong><button onClick={() => { navigator.clipboard?.writeText(roomCode); tell('Code copié.'); }} title="Copier le code">⧉</button></div></div>
      <div className="room-grid"><section className="room-main">
          {game.phase === 'lobby' ? <div className="lobby-banner"><div><span className="eyebrow">{isHost ? 'C’EST TOI LE MJ' : `BIENVENUE ${myName.toUpperCase()}`}</span><h2>{game.players.length === 0 ? 'Le salon est ouvert.' : game.players.length === 1 ? '1 joueur dans la salle.' : `${game.players.length} joueurs dans la salle.`}</h2><p>{isHost ? 'Répartis les joueurs, nomme les capitaines, puis lance la première manche.' : 'Choisis ton équipe. Le MJ s’occupe de la suite.'}</p></div><div className="lobby-vinyl">B<span>•</span></div></div> : <GameBoard game={game} isHost={isHost} myId={myId} myTeam={myTeam} privateTrack={privateTrack} secondsLeft={secondsLeft} teamColor={teamColor} hostAction={hostAction} clientAction={clientAction} mediaRef={mediaRef} mediaSource={mediaSource} ytEmbed={ytEmbed} hostVolume={hostVolume} onHostVolumeChange={setHostVolume} />}
        {game.phase === 'lobby' && <div className="team-columns" style={{ '--team-count': game.teams.length }}>{game.teams.map((team) => <div className="team-column" key={team.id} style={{ '--team-color': teamColor(team.id) }}><div className="team-header"><span className="team-dot" /><strong>{team.name}</strong><span>{game.players.filter((player) => player.team === team.id).length}</span></div>{game.players.filter((player) => player.team === team.id).map(playerCard)}{!isHost && myId && <button className="join-team-button" onClick={() => clientAction('team', { team: team.id })}>{myTeam === team.id ? '✓ TU ES ICI' : 'REJOINDRE CETTE ÉQUIPE'}</button>}</div>)}</div>}
        {isHost && game.phase === 'lobby' && <button className="button button-dark launch-button" disabled={!game.tracks.length} onClick={() => hostAction('next')}>LANCER LA PREMIÈRE MANCHE <span>↗</span></button>}
        {!isHost && game.phase === 'lobby' && <div className="waiting-note"><span className="pulse-dot" /> En attente du maître du jeu</div>}
      </section><aside className="room-sidebar"><div className="sidebar-section"><span className="eyebrow">HÔTE · MAÎTRE DU JEU</span><div className="host-console-row"><span className="host-console-mark">H</span><div><strong>{game.hostName}</strong><small>Écran principal · hors équipes</small></div></div></div><div className="sidebar-section player-roster"><span className="eyebrow">JOUEURS · {game.players.length}</span><div className="player-list">{game.players.map(playerCard)}</div>{game.players.length === 0 && <p className="empty-roster">En attente des joueurs…</p>}</div><div className="sidebar-section room-rules"><span className="eyebrow">LE RITUEL</span><div><b>01</b> Un capitaine choisit son effet.</div><div><b>02</b> Le morceau part, les buzzers s’ouvrent.</div><div><b>03</b> Trois secondes pour répondre.</div></div><div className="room-sidebar-foot"><span className="live-dot" />{game.tracks.length} MORCEAU{game.tracks.length > 1 ? 'X' : ''} · {game.teams.length} ÉQUIPES</div></aside></div>
    </main>}

    {notice && <div className="toast" role="status">{notice}</div>}
    <footer className="site-footer"><span>BLINDROOM © 2026</span><span>FAIT POUR LES GRANDES RÉPONSES ET LES MAUVAIS REFRAINS.</span><span>01 / 01</span></footer>
  </div>;
}

function GameBoard({ game, isHost, myId, myTeam, privateTrack, secondsLeft, teamColor, hostAction, clientAction, mediaRef, mediaSource, ytEmbed, hostVolume, onHostVolumeChange }) {
  const track = game.tracks[game.round];
  const captain = game.teams.find((team) => team.id === game.pickerTeam && team.captainId === myId);
  const pickerTeam = game.teams.find((team) => team.id === game.pickerTeam);
  const targetTeam = game.teams.find((team) => team.id === game.activeTeam);
  const [modifier, setModifier] = useState('normal');
  const team = game.teams.find((item) => item.id === (game.activeTeam || myTeam));
  const chosenNames = Object.keys(game.modifiers || {}).length;
  const canLaunch = !!captain || (isHost && !!game.teams.find((item) => item.id === game.pickerTeam)?.captainId && !!game.modifiers[game.activeTeam]);
  const iframeRef = useRef(null);
  const youtubeClockRef = useRef({ round: null, remaining: 0, runStartedAt: null });

  useEffect(() => {
    if (!isHost || !iframeRef.current || !ytEmbed) return;
    const player = iframeRef.current.contentWindow;
    const send = (func, args = []) => player?.postMessage(JSON.stringify({ event: 'command', func, args }), '*');
    send('setVolume', [hostVolume]);
    const clock = youtubeClockRef.current;
    let timer;
    if (game.phase !== 'playing' || game.isPaused) {
      send('pauseVideo');
      if (clock.runStartedAt !== null) {
        clock.remaining = Math.max(0, clock.remaining - (Date.now() - clock.runStartedAt));
        clock.runStartedAt = null;
      }
      return;
    }
    if (clock.round !== game.round) {
      clock.round = game.round;
      clock.remaining = clipLimitFor(Object.values(game.modifiers)) * 1000;
    }
    send('setPlaybackRate', [Object.values(game.modifiers).includes('fast') ? 1.5 : Object.values(game.modifiers).includes('slow') ? 0.5 : 1]);
    send('playVideo');
    clock.runStartedAt = Date.now();
    timer = window.setTimeout(() => {
      send('pauseVideo');
      clock.runStartedAt = null;
      clock.remaining = 0;
    }, clock.remaining);
    return () => {
      window.clearTimeout(timer);
      if (clock.runStartedAt !== null) {
        clock.remaining = Math.max(0, clock.remaining - (Date.now() - clock.runStartedAt));
        clock.runStartedAt = null;
      }
    };
  }, [game.phase, game.isPaused, game.round, game.modifiers, isHost, ytEmbed, hostVolume]);

  if (game.phase === 'finished') return <div className="finished-panel"><span className="eyebrow">DERNIÈRE NOTE</span><h2>Fin de la face.</h2><p>Les scores sont là. Tu remets une pièce ?</p><div className="final-scores">{[...game.teams].sort((a, b) => b.score - a.score).map((item, index) => <div key={item.id} style={{ '--team-color': teamColor(item.id) }}><span>{String(index + 1).padStart(2, '0')}</span><strong>{item.name}</strong><b>{item.score}</b></div>)}</div>{isHost && <button className="button button-dark" onClick={() => hostAction('reset')}>REJOUER <span>↻</span></button>}</div>;

  return <div className="game-board">
    <div className="game-statusline"><span className="eyebrow">MANCHE {String(game.round + 1).padStart(2, '0')} / {String(game.tracks.length).padStart(2, '0')}</span><span className={`phase-pill phase-${game.phase}`}>{game.phase === 'briefing' ? 'PRÉPARATION' : game.phase === 'playing' ? 'À L’ÉCOUTE' : game.phase === 'answer' ? 'RÉPONSE' : game.phase === 'scored' ? 'POINT ACCORDÉ' : 'DÉCISION'}</span></div>
    <div className="score-strip" style={{ '--team-count': game.teams.length }}>{game.teams.map((item) => <div className={`score-team ${game.activeTeam === item.id ? 'active' : ''}`} style={{ '--team-color': teamColor(item.id) }} key={item.id}><span>{item.name}</span><b>{item.score}</b></div>)}</div>
    <section className="bonus-board" aria-label="Bonus de la manche"><div className="bonus-board-heading"><span className="eyebrow">EFFETS DU TOUR</span><span>{pickerTeam?.name} CHOISIT · TOUT LE MONDE SAUF SON CAPITAINE PEUT BUZZER</span></div><div className="bonus-board-teams">{game.teams.map((item) => { const captainName = game.players.find((player) => player.id === item.captainId)?.name; const choice = MODIFIERS.find((option) => option.id === game.modifiers[item.id]); return <div key={item.id} className="bonus-team" style={{ '--team-color': teamColor(item.id) }}><span className="bonus-cd" aria-hidden="true" /><strong>{item.name}</strong><small>{captainName ? `CAP. ${captainName}` : 'CAPITAINE À NOMMER'}</small><b className={choice ? 'bonus-chosen' : ''}>{choice?.label || (item.id === game.activeTeam ? 'EN ATTENTE' : 'AU PROCHAIN TOUR')}</b></div>; })}</div></section>
    <div className={`track-stage ${game.phase === 'playing' ? 'is-playing' : ''}`}>
      <div className="stage-art"><div className="stage-ring ring-a" /><div className="stage-ring ring-b" /><div className="stage-disc"><i /></div><span className="stage-side">FACE A<br />{String(game.round + 1).padStart(2, '0')}</span><span className="stage-frequency">{game.phase === 'playing' ? '♪ ♪ ♪' : '♫'}</span></div>
      <div className="stage-copy"><span className="eyebrow">{game.phase === 'briefing' ? `CAPITAINE ${pickerTeam?.name?.toUpperCase()} · CHOIX DU BONUS` : game.phase === 'playing' ? 'ÉCOUTE BIEN' : game.phase === 'answer' ? 'À TOI DE JOUER' : game.phase === 'scored' ? 'RÉPONSE VALIDÉE' : 'LE MJ TRANCHERA'}</span><h2>{game.phase === 'scored' && game.revealedAnswer ? game.revealedAnswer : game.phase === 'briefing' && isHost ? 'Préparez-vous à écouter' : game.phase === 'briefing' && captain ? (privateTrack?.answer || 'Le capitaine reçoit la réponse…') : `Extrait surprise ${String(game.round + 1).padStart(2, '0')}`}</h2><p>{game.phase === 'briefing' ? (isHost ? `${pickerTeam?.name} choisit l’effet; tous les autres peuvent buzzer.` : captain ? `Choisis l’effet qui s’appliquera à ${targetTeam?.name}.` : 'Les deux équipes pourront buzzer.') : game.phase === 'playing' ? 'Premier buzzer, première chance.' : game.phase === 'answer' ? `${team?.name || 'Ton équipe'} a la main.` : game.phase === 'scored' ? 'Le point est validé. Le MJ peut passer à la manche suivante.' : 'Le maître du jeu valide la réponse ou passe la main.'}</p>
        {game.phase === 'briefing' && captain && <div className="modifier-picker">{MODIFIERS.filter((item) => item.id !== 'reverse' || !!track.reverseObjectUrl).map((item) => <button key={item.id} className={modifier === item.id ? 'chosen' : ''} title={item.detail} onClick={() => setModifier(item.id)}><span className="bonus-cd" aria-hidden="true" /><b>{item.icon}</b><span>{item.label}</span></button>)}<button className="modifier-submit" onClick={() => clientAction('modifier', { team: captain.id, modifier })}>VALIDER L’EFFET POUR {targetTeam?.name?.toUpperCase()} <span>↗</span></button></div>}
        {game.phase === 'briefing' && isHost && game.demoMode && <div className="demo-modifiers"><span className="field-label">SIMULER LE CHOIX DE {pickerTeam?.name?.toUpperCase()}</span><label><span>Effet pour {targetTeam?.name}</span><select value={game.modifiers[targetTeam?.id] || ''} onChange={(event) => hostAction('modifier', { team: pickerTeam?.id, modifier: event.target.value })}><option value="">Choisir un effet…</option>{MODIFIERS.filter((option) => option.id !== 'reverse' || !!track.reverseObjectUrl).map((option) => <option value={option.id} key={option.id}>{option.label}</option>)}</select></label></div>}
        {game.phase === 'briefing' && isHost && <div className="host-briefing"><div><span>{game.modifiers[targetTeam?.id] ? 'EFFET VALIDÉ' : 'EN ATTENTE DU CAPITAINE'}</span><small>{pickerTeam?.name} choisit · les deux équipes peuvent buzzer</small></div><button className="button button-dark" disabled={!canLaunch} onClick={() => hostAction('launch')}>LANCER LE SON <span>▶</span></button></div>}
        {game.phase === 'playing' && myTeam && !isHost && !captain && <button className="buzzer-button" style={{ '--team-color': teamColor(myTeam) }} onClick={() => clientAction('buzz')}><span>BUZZ</span><small>POUR {game.teams.find((item) => item.id === myTeam)?.name.toUpperCase()}</small></button>}
        {game.phase === 'playing' && myTeam && !isHost && captain && <span className="answer-wait">Capitaine : tu ne peux pas buzzer.</span>}
        {game.phase === 'playing' && isHost && game.demoMode && <div className="demo-buzzers"><span className="field-label">SIMULER UN BUZZER · CLIQUE UN JOUEUR</span><div>{game.players.filter((player) => player.id !== pickerTeam?.captainId).map((player) => <button key={player.id} style={{ '--team-color': teamColor(player.team) }} onClick={() => hostAction('buzz', { id: player.id })}><span>{player.name}</span><small>{game.teams.find((item) => item.id === player.team)?.name}</small></button>)}</div></div>}
        {game.phase === 'answer' && <div className="answer-clock" style={{ '--team-color': teamColor(game.activeTeam) }}><strong>{secondsLeft ?? 3}</strong><span>SECONDES</span></div>}
        {game.phase === 'decision' && isHost && <div className="decision-actions"><button className="button button-correct" onClick={() => hostAction('correct')}>✓ BONNE RÉPONSE <span>+{pointsFor(game.modifiers[game.activeTeam])}</span></button><button className="button button-outline" onClick={() => hostAction('pass')}>FAUX · PASSER <span>→</span></button></div>}
        {isHost && game.phase === 'playing' && <button className="host-pause" onClick={() => hostAction('pause')}>{game.isPaused ? '▶ REPRENDRE LE SON' : 'Ⅱ METTRE EN PAUSE'}</button>}
        {game.phase === 'answer' && !isHost && <span className="answer-wait">Réponds vite, le MJ t’écoute.</span>}
        {game.phase === 'decision' && !isHost && <span className="answer-wait">Le maître du jeu vérifie la réponse…</span>}
      </div>
      {mediaSource && isHost && (track.isVideo ? <video ref={mediaRef} src={mediaSource} className="host-media" /> : <audio ref={mediaRef} src={mediaSource} className="host-media" />)}
      {ytEmbed && isHost && <iframe ref={iframeRef} className="host-youtube" src={ytEmbed} title="Blind test audio" allow="autoplay; encrypted-media; picture-in-picture" onLoad={() => iframeRef.current?.contentWindow?.postMessage(JSON.stringify({ event: 'command', func: 'setVolume', args: [hostVolume] }), '*')} />}
    </div>
    {isHost && game.phase === 'answer' && <section className="host-action-panel" aria-label="Décision du maître du jeu"><div className="host-action-summary"><span className="eyebrow">BUZZ · {team?.name?.toUpperCase()}</span><strong>{game.players.find((player) => player.id === game.buzzed)?.name || 'Joueur'}</strong><small>Temps de réponse : {secondsLeft ?? 3} s</small></div><div className="host-judgement"><button className="button button-correct" onClick={() => hostAction('correct')}>✓ BONNE RÉPONSE <span>+{pointsFor(game.modifiers[game.activeTeam])}</span></button><button className="button button-outline" onClick={() => hostAction('pass')}>FAUX · PASSER <span>→</span></button></div></section>}
    <div className="game-controls">{isHost && <><div className="secret-answer"><span>EXTRAIT DE 15 S MAX · DÉPART ALÉATOIRE</span><strong>Réponse masquée sur l’écran partagé</strong></div><label className="volume-control"><span>VOLUME {hostVolume}%</span><input aria-label="Volume du blind test" type="range" min="0" max="100" value={hostVolume} onChange={(event) => onHostVolumeChange(Number(event.target.value))} /></label><button className="button button-next" disabled={game.phase !== 'scored'} onClick={() => hostAction('next')}>MANCHE SUIVANTE <span>→</span></button></>}{!isHost && <div className="secret-answer"><span>TON ÉQUIPE</span><strong style={{ color: teamColor(myTeam) }}>{game.teams.find((item) => item.id === myTeam)?.name || 'Choisis une équipe'}</strong></div>}{game.phase === 'playing' && game.activeTeam && <div className="turn-label">MAIN À <b style={{ color: teamColor(game.activeTeam) }}>{game.teams.find((item) => item.id === game.activeTeam)?.name}</b></div>}</div>
  </div>;
}

createRoot(document.getElementById('root')).render(<App />);
