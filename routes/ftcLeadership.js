var express = require("express");
var bodyParser = require("body-parser");
var router = express.Router();
var db = require("../connection");
const { v4: uuidv4 } = require("uuid");
const socketManager = require("../lib/socket");

var jsonParser = bodyParser.json();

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

// GET /ftc-leadership — list nominees for event
router.get("/", async function (req, res) {
  const eventCode = req.headers["eventcode"];
  const year = parseInt(req.headers["year"], 10) || 2026;
  if (!eventCode) return res.status(400).json({ message: "eventCode obrigatório" });

  try {
    const events = await query(
      "SELECT idEvent FROM Events WHERE eventCode = ? AND year = ?",
      [eventCode, year]
    );
    if (!events.length) return res.json([]);
    const rows = await query(
      "SELECT * FROM FTCLeadershipNominees WHERE Events_idEvent = ? ORDER BY status, studentName",
      [events[0].idEvent]
    );
    res.json(rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: "Erro ao buscar nominees" });
  }
});

// POST /ftc-leadership — add nominee (admin)
router.post("/", jsonParser, async function (req, res) {
  if (!adminOnly(req, res)) return;
  const { studentName, teamNumber, teamName } = req.body;
  const eventCode = req.headers["eventcode"];
  const year = parseInt(req.headers["year"], 10) || 2026;
  if (!studentName || !teamNumber || !eventCode)
    return res.status(400).json({ message: "studentName, teamNumber e eventCode obrigatórios" });

  try {
    const events = await query(
      "SELECT idEvent FROM Events WHERE eventCode = ? AND year = ?",
      [eventCode, year]
    );
    if (!events.length) return res.status(404).json({ message: "Evento não encontrado" });

    const id = uuidv4();
    await query(
      "INSERT INTO FTCLeadershipNominees (idNominee, studentName, teamNumber, teamName, status, Events_idEvent) VALUES (?,?,?,?,'nominee',?)",
      [id, studentName, teamNumber, teamName ?? null, events[0].idEvent]
    );
    socketManager.emit(eventCode, "ftcleadership:changed");
    res.status(201).json({ idNominee: id, studentName, teamNumber, teamName, status: "nominee" });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: "Erro ao inserir nominee" });
  }
});

// PUT /ftc-leadership/:id — update status or name (admin)
router.put("/:id", jsonParser, async function (req, res) {
  if (!adminOnly(req, res)) return;
  const { status, studentName, teamNumber, teamName } = req.body;
  const { id } = req.params;
  const eventCode = req.headers["eventcode"];

  const allowed = ["nominee", "semifinalist", "finalist", "winner"];
  if (status && !allowed.includes(status))
    return res.status(400).json({ message: "status inválido" });

  try {
    const fields = [];
    const values = [];
    if (status)      { fields.push("status = ?");      values.push(status); }
    if (studentName) { fields.push("studentName = ?"); values.push(studentName); }
    if (teamNumber)  { fields.push("teamNumber = ?");  values.push(teamNumber); }
    if (teamName !== undefined) { fields.push("teamName = ?"); values.push(teamName); }
    if (!fields.length) return res.status(400).json({ message: "Nada a atualizar" });

    values.push(id);
    await query(`UPDATE FTCLeadershipNominees SET ${fields.join(", ")} WHERE idNominee = ?`, values);
    if (eventCode) socketManager.emit(eventCode, "ftcleadership:changed");
    res.json({ ok: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: "Erro ao atualizar nominee" });
  }
});

// DELETE /ftc-leadership/:id (admin)
router.delete("/:id", jsonParser, async function (req, res) {
  if (!adminOnly(req, res)) return;
  const { id } = req.params;
  const eventCode = req.headers["eventcode"];
  try {
    await query("DELETE FROM FTCLeadershipNominees WHERE idNominee = ?", [id]);
    if (eventCode) socketManager.emit(eventCode, "ftcleadership:changed");
    res.json({ ok: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: "Erro ao deletar nominee" });
  }
});

module.exports = router;
