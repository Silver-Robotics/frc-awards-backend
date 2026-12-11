var express    = require("express");
var bodyParser = require("body-parser");
var router     = express.Router();
var db         = require("../connection");
var jsonParser = bodyParser.json();
const { v4: uuidv4 } = require("uuid");

function query(sql, params) {
  return new Promise((resolve, reject) =>
    db.query(sql, params, (err, rows) => (err ? reject(err) : resolve(rows)))
  );
}

function adminOnly(req, res) {
  const roles = req.user?.["https://myapp.example.com/roles"] ?? [];
  if (!roles.includes("admin")) {
    res.status(403).json({ message: "Acesso negado" });
    return false;
  }
  return true;
}

async function resolveEvent(eventCode, year, res) {
  const rows = await query("SELECT idEvent FROM Events WHERE eventCode = ? AND year = ?", [eventCode, year]);
  if (!rows.length) { res.status(404).json({ message: "Evento não encontrado" }); return null; }
  return rows[0].idEvent;
}

async function setRoomJudges(idRoom, judgeIds = []) {
  await query("DELETE FROM ImpactRoomJudges WHERE ImpactRooms_idRoom = ?", [idRoom]);
  if (judgeIds.length) {
    const placeholders = judgeIds.map(() => "(?,?)").join(",");
    const values = judgeIds.flatMap(id => [idRoom, id]);
    await query(`INSERT IGNORE INTO ImpactRoomJudges (ImpactRooms_idRoom, Judges_idJudges) VALUES ${placeholders}`, values);
  }
}

// ── GET /api/impact-rooms ─────────────────────────────────────────────────────
router.get("/", async (req, res) => {
  const eventCode = req.headers["eventcode"];
  const year = parseInt(req.headers['year'], 10) || 2026;
  if (!eventCode) return res.status(400).json({ message: "Header 'eventCode' obrigatório" });
  try {
    const eventId = await resolveEvent(eventCode, year, res);
    if (!eventId) return;
    const rows = await query(
      "SELECT * FROM ImpactRooms WHERE Events_idEvent = ? ORDER BY sortOrder, idRoom",
      [eventId]
    );
    // Attach judges to each room
    const roomsWithJudges = await Promise.all(rows.map(async (room) => {
      const judges = await query(
        `SELECT j.idJudges, j.judgeName
         FROM ImpactRoomJudges irj
         JOIN Judges j ON j.idJudges = irj.Judges_idJudges
         WHERE irj.ImpactRooms_idRoom = ?`,
        [room.idRoom]
      );
      return { ...room, judges };
    }));
    res.json(roomsWithJudges);
  } catch (err) {
    console.error("❌ GET /impact-rooms:", err.message);
    res.status(500).json({ message: "Erro interno" });
  }
});

// ── POST /api/impact-rooms ────────────────────────────────────────────────────
router.post("/", jsonParser, async (req, res) => {
  if (!adminOnly(req, res)) return;
  const eventCode = req.headers["eventcode"];
  const year = parseInt(req.headers['year'], 10) || 2026;
  if (!eventCode) return res.status(400).json({ message: "Header 'eventCode' obrigatório" });
  const { name, sortOrder = 0, judgeIds = [] } = req.body;
  if (!name) return res.status(400).json({ message: "Campo 'name' obrigatório" });
  try {
    const eventId = await resolveEvent(eventCode, year, res);
    if (!eventId) return;
    const idRoom = uuidv4();
    await query(
      "INSERT INTO ImpactRooms (idRoom, name, sortOrder, Events_idEvent) VALUES (?, ?, ?, ?)",
      [idRoom, name, sortOrder, eventId]
    );
    await setRoomJudges(idRoom, judgeIds);
    res.status(201).json({ idRoom, name, sortOrder, Events_idEvent: eventId, judges: [] });
  } catch (err) {
    console.error("❌ POST /impact-rooms:", err.message);
    res.status(500).json({ message: "Erro interno" });
  }
});

// ── PUT /api/impact-rooms/:id ─────────────────────────────────────────────────
router.put("/:id", jsonParser, async (req, res) => {
  if (!adminOnly(req, res)) return;
  const { name, judgeIds } = req.body;
  if (!name) return res.status(400).json({ message: "Campo 'name' obrigatório" });
  try {
    await query("UPDATE ImpactRooms SET name = ? WHERE idRoom = ?", [name, req.params.id]);
    if (Array.isArray(judgeIds)) await setRoomJudges(req.params.id, judgeIds);
    res.json({ message: "Sala atualizada" });
  } catch (err) {
    console.error("❌ PUT /impact-rooms/:id:", err.message);
    res.status(500).json({ message: "Erro interno" });
  }
});

// ── DELETE /api/impact-rooms/:id ──────────────────────────────────────────────
// ON DELETE CASCADE em ImpactSlots cuida da limpeza automaticamente.
router.delete("/:id", async (req, res) => {
  if (!adminOnly(req, res)) return;
  try {
    await query("DELETE FROM ImpactRooms WHERE idRoom = ?", [req.params.id]);
    res.json({ message: "Sala removida" });
  } catch (err) {
    console.error("❌ DELETE /impact-rooms/:id:", err.message);
    res.status(500).json({ message: "Erro interno" });
  }
});

module.exports = router;
