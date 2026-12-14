var express = require("express");
var bodyParser = require("body-parser");
var router = express.Router();
var db = require("../connection");
const fileparser = require("../fileparser");
const multer = require("multer");

const { v4: uuidv4 } = require("uuid");

const { upload: s3Upload, signedUrl } = require("../lib/s3");
const socketManager = require("../lib/socket");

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

// Look up eventCode by Teams_idTeams (fire-and-forget socket helper)
function emitByTeam(teamId) {
  db.query(
    `SELECT e.eventCode FROM Teams t
     JOIN Events e ON e.idEvent = t.Events_idEvent
     WHERE t.idTeams = ? LIMIT 1`,
    [teamId],
    (err, rows) => {
      if (!err && rows?.[0]?.eventCode) {
        socketManager.emit(rows[0].eventCode, "awards:changed");
      }
    }
  );
}

function emitByAward(awardId) {
  db.query(
    `SELECT e.eventCode FROM Awards a
     JOIN Events e ON e.idEvent = a.Events_idEvent
     WHERE a.idAwards = ? LIMIT 1`,
    [awardId],
    (err, rows) => {
      if (!err && rows?.[0]?.eventCode) {
        socketManager.emit(rows[0].eventCode, "awards:changed");
      }
    }
  );
}

const fileFilter = (req, file, cb) => {
  if (file.mimetype === "image/jpeg" || file.mimetype === "image/png") {
    cb(null, true);
  } else {
    cb(new Error("Formato de imagem inválido"), false);
  }
};

const upload = multer({ storage: multer.memoryStorage(), fileFilter });

// create application/json parser
var jsonParser = bodyParser.json();

// /* GET teams listing. */
// router.get("/", function (req, res, next) {
//   // var paramsGetFiles = {
//   //   Bucket: process.env.BUCKETEER_BUCKET_NAME,
//   // };
//   // var myFilesData = [];
//   // s3.listObjects(paramsGetFiles, function (err, data) {
//   //   if (err) throw err;
//   //   myFilesData = data.Contents;

//     var sql =
//       "SELECT * FROM Awards WHERE ";
//     let values = [req.params.award, req.params.award, req.params.award];
//     db.query(sql, values, (err, result) => {
//       if (err) throw err;
//       // result.forEach((element) => {
//       //   imageFile = myFilesData.filter((file) => {
//       //     return (
//       //       file.Key.includes(element.value) &&
//       //       file.Key.includes(req.params.award)
//       //     );
//       //   });
//       //   if (imageFile.length > 0) {
//       //     console.log("Image File", imageFile);
//       //     element.imageLink = `https://bucketeer-bb581943-573c-48b1-8ec2-b31b1cc21958.s3.us-east-1.amazonaws.com/${element.value}-${req.params.award}`;
//       //   }
//       // });
//       res.send(result);
//     });
//   });
// //});

const FTC_MCI_AWARDS = ["Innovate Award", "Design Award", "Control Award"];
const FTC_TA_AWARDS  = ["Connect Award",  "Reach Award",  "Sustain Award"];

/**
 * For FTC events, keep "Inspire Award" rows in sync with team eligibility.
 * A team qualifies when nominated in ALL THREE: MCI, TA, and Think Award.
 * - Inserts rows for newly qualifying teams.
 * - Removes rows for teams that lost eligibility (only if unplaced).
 */
async function syncInspireEligibility(eventId) {
  // A team qualifies for Inspire if it has at least one row in each of the
  // three category groups (MCI, TA, Think) — nominated or in consideration.
  // No nominated=1 filter: being in the judging pipeline for all 3 categories
  // is enough to appear on the Inspire list.
  const qualifying = await query(`
    SELECT mci.Teams_idTeams
    FROM (
      SELECT DISTINCT Teams_idTeams FROM Awards
      WHERE Events_idEvent = ? AND awardName IN (?, ?, ?)
    ) mci
    INNER JOIN (
      SELECT DISTINCT Teams_idTeams FROM Awards
      WHERE Events_idEvent = ? AND awardName IN (?, ?, ?)
    ) ta    ON ta.Teams_idTeams = mci.Teams_idTeams
    INNER JOIN (
      SELECT DISTINCT Teams_idTeams FROM Awards
      WHERE Events_idEvent = ? AND awardName = 'Think Award'
    ) think ON think.Teams_idTeams = mci.Teams_idTeams
  `, [
    eventId, ...FTC_MCI_AWARDS,
    eventId, ...FTC_TA_AWARDS,
    eventId,
  ]);

  const qualifyingIds = new Set(qualifying.map(r => r.Teams_idTeams));

  const existing = await query(
    "SELECT Teams_idTeams, placement FROM Awards WHERE Events_idEvent = ? AND awardName = 'Inspire Award'",
    [eventId]
  );
  const existingById = new Map(existing.map(r => [r.Teams_idTeams, r]));

  for (const id of qualifyingIds) {
    if (!existingById.has(id)) {
      await query(
        `INSERT INTO Awards
           (idAwards, Teams_idTeams, awardName, Events_idEvent, category, sort_order, nominated, awarded, placement)
         VALUES (?, ?, 'Inspire Award', ?, 'AE', 0, 1, 0, NULL)`,
        [uuidv4(), id, eventId]
      );
    }
  }

  for (const [id, row] of existingById) {
    if (!qualifyingIds.has(id) && !row.placement) {
      await query(
        "DELETE FROM Awards WHERE Teams_idTeams = ? AND Events_idEvent = ? AND awardName = 'Inspire Award'",
        [id, eventId]
      );
    }
  }
}

/* GET awards listing filtered by eventCode (from header) */
router.get("/", async function (req, res) {
  const eventCode = req.headers.eventcode;
  const year = parseInt(req.headers['year'], 10) || 2026;

  if (!eventCode) {
    return res.status(400).json({ error: "Header 'eventCode' é obrigatório." });
  }

  try {
    // Look up event to know the program (FTC vs FRC) and idEvent
    const events = await query(
      "SELECT idEvent, program FROM Events WHERE eventCode = ? AND year = ?",
      [eventCode, year]
    );
    if (!events.length) return res.status(404).json({ error: "Evento não encontrado." });
    const { idEvent, program } = events[0];

    // For FTC: keep Inspire Award rows in sync with team eligibility
    if (program === "ftc") {
      await syncInspireEligibility(idEvent);
    }

    const result = await query(`
      SELECT
        a.*,
        t.value AS teamNumber,
        t.text  AS teamName,
        t.school,
        t.state,
        CASE WHEN al.awardName IS NOT NULL THEN 1 ELSE 0 END AS locked
      FROM Awards a
      JOIN Events e ON a.Events_idEvent = e.idEvent
      JOIN Teams  t ON a.Teams_idTeams  = t.idTeams
      LEFT JOIN AwardLocks al
        ON al.awardName = a.awardName AND al.Events_idEvent = a.Events_idEvent
      WHERE e.eventCode = ? AND e.year = ?
      ORDER BY sort_order
    `, [eventCode, year]);

    const signed = result.map(row => ({
      ...row,
      imagePath: row.imagePath ? signedUrl(row.imagePath) : null,
    }));

    res.json(signed);
  } catch (err) {
    console.error("Erro ao buscar prêmios:", err);
    res.status(500).json({ error: "Erro interno ao buscar prêmios." });
  }
});


router.get("/non-nominated/teams", jsonParser, function (req, res) {
  const eventCode = req.headers.eventcode;
  const year = parseInt(req.headers['year'], 10) || 2026;

  const sql = `
    SELECT t.*
    FROM Teams t
    JOIN Events e ON e.idEvent = t.Events_idEvent
    LEFT JOIN Awards a
      ON a.Teams_idTeams = t.idTeams
      AND a.Events_idEvent = e.idEvent
    WHERE e.eventCode = ? AND e.year = ?
    AND a.idAwards IS NULL
    ORDER BY CAST(value AS UNSIGNED)
  `;

  db.query(sql, [eventCode, year], (err, result) => {
    if (err) {
      console.error(err);
      return res.status(500).json({ error: err });
    }

    res.json(result);
  });
});

router.put("/", jsonParser, function (req, res) {
  console.log("PUT")
  var sql = "UPDATE awards SET nominated = ? WHERE Teams_idTeams = ? AND awardName = ? ";
  var values = [req.body.nominated, req.body.id, req.body.award];

  db.query(sql, values, function (err, result) {
    if (err) throw err;
    console.log("1 record updated");
    emitByTeam(req.body.id);
    res.send("Inserted");
  });
});

router.put("/awarded", jsonParser, async function (req, res) {
  const { id, award } = req.body;
  // Support both legacy boolean `awarded` and new integer `placement` (1/2/3/null)
  let placement = req.body.placement !== undefined ? req.body.placement : null;
  if (placement === undefined || placement === null) {
    // Legacy: convert boolean awarded to placement
    placement = req.body.awarded ? 1 : null;
  }
  const isAwarded = placement !== null;

  const eventCode = req.headers["eventcode"];
  const year = parseInt(req.headers["year"], 10) || 2026;

  try {
    // Resolve Events_idEvent for this event (required to scope all queries)
    const events = await query(
      "SELECT idEvent FROM Events WHERE eventCode = ? AND year = ?",
      [eventCode, year]
    );
    if (!events.length) return res.status(404).json({ message: "Evento não encontrado" });
    const { idEvent } = events[0];

    // Set placement on this team/award, scoped to this event
    const updateResult = await query(
      "UPDATE Awards SET awarded = ?, placement = ? WHERE Teams_idTeams = ? AND awardName = ? AND Events_idEvent = ?",
      [isAwarded ? 1 : 0, placement, id, award, idEvent]
    );

    if (updateResult.affectedRows === 0 && isAwarded) {
      // No existing row — insert one (e.g. Inspire Award before first sync)
      const maxOrder = await query(
        "SELECT COALESCE(MAX(sort_order), -1) + 1 AS next FROM Awards WHERE Teams_idTeams = ? AND Events_idEvent = ?",
        [id, idEvent]
      );
      await query(
        `INSERT INTO Awards
          (idAwards, Teams_idTeams, awardName, Events_idEvent, category, sort_order, nominated, awarded, placement)
         VALUES (?, ?, ?, ?, 'AE', ?, 1, ?, ?)`,
        [uuidv4(), id, award, idEvent, maxOrder[0].next, isAwarded ? 1 : 0, placement]
      );
    }

    // A215: clear placement from this team on all OTHER awards in this event only
    if (isAwarded) {
      await query(
        "UPDATE Awards SET awarded = 0, placement = NULL WHERE Teams_idTeams = ? AND Events_idEvent = ? AND awardName <> ?",
        [id, idEvent, award]
      );
    }

    emitByTeam(id);
    res.json({ ok: true, placement });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: "Erro ao atualizar placement" });
  }
});

// ── PUT /awards/lock ─────────────────────────────────────────────────────────
router.put("/lock", jsonParser, async function (req, res) {
  if (!adminOnly(req, res)) return;
  const { awardName, locked } = req.body;
  const eventCode = req.headers["eventcode"];
  const year = parseInt(req.headers['year'], 10) || 2026;
  if (!awardName || !eventCode) return res.status(400).json({ message: "awardName e eventCode obrigatórios" });
  try {
    const events = await query("SELECT idEvent FROM Events WHERE eventCode = ? AND year = ?", [eventCode, year]);
    if (!events.length) return res.status(404).json({ message: "Evento não encontrado" });
    const eventId = events[0].idEvent;
    if (locked) {
      await query("INSERT IGNORE INTO AwardLocks (awardName, Events_idEvent) VALUES (?, ?)", [awardName, eventId]);
    } else {
      await query("DELETE FROM AwardLocks WHERE awardName = ? AND Events_idEvent = ?", [awardName, eventId]);
    }
    socketManager.emit(eventCode, "awards:changed");
    res.json({ success: true, locked });
  } catch (err) {
    console.error("❌ PUT /awards/lock:", err.message);
    res.status(500).json({ message: "Erro interno" });
  }
});

router.put("/order", jsonParser, async function (req, res) {
  const updates = req.body.awards;
  console.log("updates", updates)

  try {
    // Reject reorder if the award is locked
    if (updates.length > 0) {
      const lockCheck = await query(
        `SELECT al.awardName FROM Awards a
         JOIN AwardLocks al ON al.awardName = a.awardName AND al.Events_idEvent = a.Events_idEvent
         WHERE a.idAwards = ? LIMIT 1`,
        [updates[0].id]
      );
      if (lockCheck.length) {
        return res.status(423).json({ error: "Award is locked" });
      }
    }

    const promises = updates.map(item => {
      return new Promise((resolve, reject) => {
        db.query(
          "UPDATE Awards SET `sort_order` = ? WHERE idAwards = ?",
          [item.order, item.id],
          (err) => {
            if (err) reject(err);
            else resolve();
          }
        );
      });
    });

    await Promise.all(promises);

    // Emit after all orders updated — look up eventCode from first award
    if (updates.length > 0) emitByAward(updates[0].id);

    res.json({ success: true });

  } catch (error) {
    console.error(error);
    res.status(500).json({ error });
  }
});

router.patch("/:idAwards", jsonParser, function (req, res) {
  const { motive, awardName, judge, category } = req.body;
  const fields = [];
  const values = [];

  if (motive    !== undefined) { fields.push("motive = ?");    values.push(motive); }
  if (awardName !== undefined) { fields.push("awardName = ?"); values.push(awardName); }
  if (judge     !== undefined) { fields.push("judge = ?");     values.push(judge); }
  if (category  !== undefined) { fields.push("category = ?");  values.push(category); }

  if (fields.length === 0) {
    return res.status(400).json({ error: "Nothing to update" });
  }

  values.push(req.params.idAwards);

  db.query(
    `UPDATE Awards SET ${fields.join(", ")} WHERE idAwards = ?`,
    values,
    function (err) {
      if (err) {
        console.error("PATCH /awards/:id:", err);
        return res.status(500).json({ error: err.message });
      }
      emitByAward(req.params.idAwards);
      res.json({ success: true });
    }
  );
});

router.delete("/", jsonParser, function (req, res) {
  var sql = "DELETE FROM Awards WHERE Teams_idTeams = ? AND awardName = ? ";
  var values = [req.body.id, req.body.award];

  // Capture eventCode before deletion (row won't exist after)
  emitByTeam(req.body.id);

  db.query(sql, values, function (err, result) {
    if (err) throw err;
    console.log("1 record deleted");
    res.send("Deleted");
  });
});

//https://bucketeer-dd8b11fb-c2ce-40a9-84a9-db3c9d5a341c.s3.us-east-1.amazonaws.com/standard.png


router.post("/", upload.single("image"), async function (req, res) {
  const image   = req.file;
  const reqData = req.body;

  let imageKey = null;

  if (image) {
    const ext = (image.originalname.split(".").pop() || "jpg").toLowerCase();
    imageKey = `awards/${uuidv4()}.${ext}`;
    try {
      await s3Upload(imageKey, image.buffer, image.mimetype);
    } catch (err) {
      console.error("S3 upload error:", err);
      return res.status(500).json({ error: "Erro ao enviar imagem para S3." });
    }
  }

  const year = parseInt(req.headers['year'], 10) || 2026;
  const sql =
    "INSERT INTO Awards (idAwards,awardName,motive,nominated,judge,category,Teams_idTeams,Events_idEvent,imagePath) " +
    "VALUES (?,?,?,true,?,?,(SELECT idTeams FROM Teams WHERE value = ?),(SELECT idEvent FROM Events WHERE eventCode = ? AND year = ?),?)";
  const values = [
    uuidv4(), reqData.awardName, reqData.motive,
    reqData.judge, reqData.category, reqData.value,
    req.headers["eventcode"], year, imageKey,
  ];

  db.query(sql, values, function (err) {
    if (err) {
      console.error("DB insert error:", err);
      return res.status(500).json({ SqlError: err, errno: 1010, Status: 500 });
    }
    socketManager.emit(req.headers["eventcode"], "awards:changed");
    res.json({ success: true });
  });
});

module.exports = router;
