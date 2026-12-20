const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const cors = require('cors');
const fs = require('fs');
const path = require('path');

const app = express();
app.use(cors());
app.use(express.json());

const server = http.createServer(app);
const io = new Server(server, {
  cors: { origin: "*", methods: ["GET", "POST"] }
});

// ===== ذخیره‌سازی =====
const DATA_FILE = path.join(__dirname, 'data.json');

function defaultData() {
  return {
    worldId: 1,
    worldStart: Date.now(),
    players: {},
    alliances: {},
    pvp: {},
    attackLogs: [],
    medals: {}
  };
}

function loadData() {
  if (fs.existsSync(DATA_FILE)) {
    try { return JSON.parse(fs.readFileSync(DATA_FILE, 'utf8')); }
    catch(e) { return defaultData(); }
  }
  return defaultData();
}

let data = loadData();

function saveData() {
  try { fs.writeFileSync(DATA_FILE, JSON.stringify(data, null, 2)); }
  catch(e) { console.error('save error', e); }
}

// ===== ریست ۳۰ روزه =====
const THIRTY_DAYS = 30 * 24 * 60 * 60 * 1000;

function checkWorldReset() {
  if (Date.now() - data.worldStart > THIRTY_DAYS) {
    const medals = calculateMedals();
    data.medals = medals;
    data.worldId++;
    data.worldStart = Date.now();
    data.players = {};
    data.alliances = {};
    data.pvp = {};
    data.attackLogs = [];
    saveData();
    io.emit('world_reset', { worldId: data.worldId, medals });
    return true;
  }
  return false;
}

function calculateMedals() {
  const playersArr = Object.values(data.players);
  if (playersArr.length === 0) return {};
  const topAlliance = Object.entries(data.alliances)
    .sort((a, b) => (b[1].score || 0) - (a[1].score || 0))[0];
  return {
    winningAlliance: topAlliance ? topAlliance[1].name : null,
    topKiller: [...playersArr].sort((a,b) => (b.kills||0)-(a.kills||0))[0]?.name,
    topEngineer: [...playersArr].sort((a,b) => (b.score||0)-(a.score||0))[0]?.name,
    topLooter: [...playersArr].sort((a,b) => (b.loot||0)-(a.loot||0))[0]?.name,
    topDefender: [...playersArr].sort((a,b) => (b.defWins||0)-(a.defWins||0))[0]?.name
  };
}

// ===== API =====
app.get('/', (req, res) => {
  res.send('رستاخیز قبایل — سرور فعال است ✅');
});

app.get('/api/status', (req, res) => {
  res.json({
    worldId: data.worldId,
    worldStart: data.worldStart,
    playersOnline: Object.keys(data.players).length,
    alliances: Object.keys(data.alliances).length
  });
});

// ===== Socket.io =====
io.on('connection', (socket) => {
  console.log('🔌 اتصال جدید:', socket.id);

  socket.on('register', (playerData) => {
    checkWorldReset();
    data.players[socket.id] = {
      id: socket.id,
      name: playerData.name || 'بازیکن',
      faction: playerData.faction || 'روم',
      x: playerData.x || 0,
      y: playerData.y || 0,
      score: playerData.score || 0,
      kills: 0,
      loot: 0,
      defWins: 0,
      createdAt: Date.now(),
      allianceId: null,
      online: true
    };
    saveData();
    io.emit('players_update', getPlayersList());
    socket.emit('registered', { id: socket.id, worldId: data.worldId });
  });

  socket.on('update_position', (pos) => {
    if (data.players[socket.id]) {
      data.players[socket.id].x = pos.x;
      data.players[socket.id].y = pos.y;
      data.players[socket.id].score = pos.score || 0;
      io.emit('players_update', getPlayersList());
    }
  });

  socket.on('create_alliance', ({ name, isOpen }) => {
    const p = data.players[socket.id];
    if (!p || p.allianceId) return;
    const id = 'A' + Date.now();
    data.alliances[id] = {
      id, name, leader: socket.id,
      coLeaders: [],
      members: [socket.id],
      isOpen: !!isOpen,
      score: 0,
      chat: [],
      createdAt: Date.now()
    };
    p.allianceId = id;
    saveData();
    io.emit('alliances_update', getAlliancesList());
    socket.emit('alliance_joined', data.alliances[id]);
  });

  socket.on('join_alliance', (allianceId) => {
    const p = data.players[socket.id];
    const a = data.alliances[allianceId];
    if (!p || !a || p.allianceId) return;
    if (!a.isOpen) {
      socket.emit('error_msg', 'این اتحاد فقط با دعوت است');
      return;
    }
    if (a.members.length >= 8) {
      socket.emit('error_msg', 'اتحاد پر است (حداکثر ۸ عضو)');
      return;
    }
    a.members.push(socket.id);
    p.allianceId = allianceId;
    saveData();
    io.emit('alliances_update', getAlliancesList());
    io.to(allianceId).emit('alliance_updated', a);
    socket.emit('alliance_joined', a);
  });

  socket.on('invite_to_alliance', ({ targetId, allianceId }) => {
    const target = data.players[targetId];
    const a = data.alliances[allianceId];
    if (!target || !a) return;
    if (a.leader !== socket.id) return;
    if (a.members.length >= 8) {
      socket.emit('error_msg', 'اتحاد پر است');
      return;
    }
    const msg = {
      from: socket.id,
      fromName: data.players[socket.id]?.name || '؟',
      to: targetId,
      text: `دعوت به اتحاد ${a.name}`,
      type: 'alliance_invite',
      allianceId,
      time: Date.now()
    };
    if (!data.pvp[targetId]) data.pvp[targetId] = [];
    data.pvp[targetId].push(msg);
    saveData();
    io.to(targetId).emit('pvp_message', msg);
  });

  socket.on('accept_alliance_invite', ({ allianceId }) => {
    const p = data.players[socket.id];
    const a = data.alliances[allianceId];
    if (!p || !a || p.allianceId) return;
    if (a.members.length >= 8) {
      socket.emit('error_msg', 'اتحاد پر است');
      return;
    }
    a.members.push(socket.id);
    p.allianceId = allianceId;
    saveData();
    io.emit('alliances_update', getAlliancesList());
    io.to(allianceId).emit('alliance_updated', a);
    socket.emit('alliance_joined', a);
  });

  socket.on('leave_alliance', () => {
    const p = data.players[socket.id];
    if (!p || !p.allianceId) return;
    const a = data.alliances[p.allianceId];
    if (a) {
      a.members = a.members.filter(m => m !== socket.id);
      if (a.leader === socket.id) {
        if (a.members.length > 0) a.leader = a.members[0];
        else delete data.alliances[a.id];
      }
    }
    p.allianceId = null;
    saveData();
    io.emit('alliances_update', getAlliancesList());
    socket.emit('alliance_left');
  });

  socket.on('alliance_chat', (text) => {
    const p = data.players[socket.id];
    if (!p || !p.allianceId) return;
    const a = data.alliances[p.allianceId];
    if (!a) return;
    const msg = {
      from: socket.id,
      fromName: p.name,
      text,
      time: Date.now()
    };
    a.chat.push(msg);
    if (a.chat.length > 100) a.chat.shift();
    saveData();
    io.to(a.id).emit('alliance_chat_msg', msg);
  });

  socket.on('pvp_message', ({ to, text }) => {
    const from = data.players[socket.id];
    const target = data.players[to];
    if (!from || !target) return;
    const msg = {
      from: socket.id,
      fromName: from.name,
      to,
      text,
      time: Date.now()
    };
    if (!data.pvp[to]) data.pvp[to] = [];
    data.pvp[to].push(msg);
    if (!data.pvp[socket.id]) data.pvp[socket.id] = [];
    data.pvp[socket.id].push(msg);
    saveData();
    io.to(to).emit('pvp_message', msg);
    socket.emit('pvp_message', msg);
  });

  socket.on('get_pvp_history', ({ withId }) => {
    const history = (data.pvp[socket.id] || []).filter(m => m.to === withId || m.from === withId);
    socket.emit('pvp_history', history);
  });

  socket.on('attack_player', ({ targetId, myAtk, lootCap }) => {
    const attacker = data.players[socket.id];
    const target = data.players[targetId];
    if (!attacker || !target) return;

    const targetDef = target.score * 5 + 50;
    const finalAtk = myAtk * (0.9 + Math.random() * 0.2);
    const success = finalAtk > targetDef;

    const result = {
      from: socket.id,
      fromName: attacker.name,
      to: targetId,
      success,
      power: Math.floor(finalAtk),
      defense: Math.floor(targetDef),
      time: Date.now()
    };

    if (success) {
      attacker.kills = (attacker.kills || 0) + 1;
      attacker.loot = (attacker.loot || 0) + lootCap;
    } else {
      target.defWins = (target.defWins || 0) + 1;
    }

    io.to(targetId).emit('incoming_attack', {
      fromName: attacker.name,
      power: Math.floor(finalAtk),
      success
    });

    saveData();
    socket.emit('attack_result', result);
  });

  socket.on('disconnect', () => {
    if (data.players[socket.id]) {
      data.players[socket.id].online = false;
    }
    saveData();
    io.emit('players_update', getPlayersList());
    console.log('❌ قطع:', socket.id);
  });
});

function getPlayersList() {
  return Object.values(data.players).filter(p => p.online);
}

function getAlliancesList() {
  return Object.values(data.alliances).map(a => ({
    id: a.id, name: a.name,
    leaderName: data.players[a.leader]?.name || '؟',
    members: a.members.length,
    score: a.score || 0,
    isOpen: a.isOpen
  }));
}

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
  console.log(`🚀 سرور رستاخیز قبایل روی پورت ${PORT} فعال شد`);
});
