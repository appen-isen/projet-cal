import path from "path";
import fs from "fs/promises";
import express from "express";
import dotenv from "dotenv";
import { DatabaseSync } from "node:sqlite";
import { createHash, randomInt, timingSafeEqual } from "crypto";

/*  Loading & processing the .env  ------------------------------ */
const dirname = import.meta.dirname;
dotenv.config({ path: path.join(dirname, ".env"), quiet: true });

const PORT = process.env.PORT || 8080;
const FRONTEND_DIR = path.join(dirname, "..", "frontend");
const LAST_DAY = 24; // Number of boxes in the calendar

// Registrations close (and the winner is drawn) at this hour on the prize's day, the next box opens at midnight
const CLOSING_HOUR = Number(process.env.CLOSING_HOUR ?? 19);
if (!Number.isInteger(CLOSING_HOUR) || CLOSING_HOUR < 1 || CLOSING_HOUR > 24) {
    console.error(`CLOSING_HOUR must be an integer between 1 and 24 (24 = midnight)`);
    process.exit(1);
}
const closingTime = (year, month, day) => new Date(year, month - 1, day, CLOSING_HOUR);

if (!process.env.PRIZES_FILENAME) {
    console.error("PRIZES_FILENAME is not set (in backend/.env or as an environment variable)");
    process.exit(1);
}
const PRIZES_PATH = path.resolve(dirname, process.env.PRIZES_FILENAME);
const REGISTRATIONS_PATH = path.resolve(dirname, process.env.REGISTRATIONS_FILENAME || "data/registrations.db");

// School address, e.g. jean-pierre.dupont@isen-ouest.yncrea.fr
const EMAIL_REGEX = /^[a-z0-9-]+(\.[a-z0-9-]+)+@isen-ouest\.yncrea\.fr$/;
// Letters (accents included), spaces, hyphens and apostrophes
const NAME_REGEX = /^\p{L}[\p{L} '’-]*$/u;
const NAME_MAX_LENGTH = 60;

// Password of the /bde page (CSV export & new draw), the page is disabled if it isn't set
const BDE_PASSWORD = process.env.BDE_PASSWORD || null;
if (!BDE_PASSWORD) console.warn("BDE_PASSWORD is not set, the /bde page is disabled");

/*  Fake clock for testing (ignored in production)  ------------------------------ */
// FAKE_NOW=2026-12-03T12:00 starts the server's clock at that date, then time flows normally
let clockOffset = 0;
if (process.env.FAKE_NOW && process.env.NODE_ENV !== "production") {
    const fakeNow = Date.parse(process.env.FAKE_NOW);
    if (Number.isNaN(fakeNow)) {
        console.error(`FAKE_NOW is not a valid date: ${process.env.FAKE_NOW}`);
        process.exit(1);
    }
    clockOffset = fakeNow - Date.now();
    console.warn(`FAKE_NOW is set, the server's clock starts at ${new Date(fakeNow).toString()}`);
}
const serverNow = () => new Date(Date.now() + clockOffset);

/*  Loading & validating the prizes  ------------------------------ */
function validatePrizes(data) {
    if (!Number.isInteger(data?.year)) throw new Error(`"year" must be an integer`);
    if (!Number.isInteger(data.month) || data.month < 1 || data.month > 12) throw new Error(`"month" must be an integer between 1 and 12`);
    if (!Array.isArray(data.prizes)) throw new Error(`"prizes" must be an array`);

    const isOptionalString = (value) => value === undefined || (typeof value === "string" && value !== "");
    const seenDays = new Set();

    data.prizes.forEach((prize, i) => {
        if (!Number.isInteger(prize?.day) || prize.day < 1 || prize.day > LAST_DAY) throw new Error(`prizes[${i}].day must be an integer between 1 and ${LAST_DAY}`);
        if (seenDays.has(prize.day)) throw new Error(`prizes[${i}].day: day ${prize.day} already has a prize (one prize per day)`);
        seenDays.add(prize.day);

        if (typeof prize.name !== "string" || !prize.name) throw new Error(`prizes[${i}].name must be a non-empty string`);
        if (!isOptionalString(prize.note)) throw new Error(`prizes[${i}].note must be a non-empty string if set`);
        if (!isOptionalString(prize.image)) throw new Error(`prizes[${i}].image must be a non-empty string if set`);
    });
}

// Read on every request so prizes.json can be edited without restarting the server
async function loadPrizes() {
    const prizes_content = await fs.readFile(PRIZES_PATH, "utf8");
    const prizes_data = JSON.parse(prizes_content);
    validatePrizes(prizes_data);
    return prizes_data;
}

/*  Route for getting current and old prizes  ------------------------------ */
/*
    Return the calendar state, only exposing the prizes whose day has started:
    {
        year, month,
        now: <ISO date>,        // Server time, the client uses it to sync its countdown
        opens_at: <ISO date>,   // Day 1 at midnight
        closes_at: <ISO date>,  // Day after the last box at midnight
        opened_days: <number>,  // Number of boxes whose day has started (0 to 24)
        prizes: [{ day, name, note?, image?, open, closes_at?, winner? }]
        // open: registrations open (from midnight to CLOSING_HOUR), closes_at: only while open, winner: once closed
    }
*/
async function getAvailablePrizes(_, res) {
    let prizes_data;
    try {
        prizes_data = await loadPrizes();
    } catch (err) {
        console.error(`Error loading ${PRIZES_PATH}: ${err.message}`);
        return res.status(500).json({ error: "Unable to load prizes" });
    }

    const now = serverNow();
    const { year, month } = prizes_data;
    const dayStart = (day) => new Date(year, month - 1, day);

    let opened_days = 0;
    while (opened_days < LAST_DAY && dayStart(opened_days + 1) <= now) opened_days++;

    const prizes = prizes_data.prizes
        .filter(prize => prize.day <= opened_days)
        .map(({ day, name, note, image }) => {
            const closesAt = closingTime(year, month, day);
            const open = now < closesAt;
            return {
                day,
                name,
                note,
                image,
                open,
                closes_at: open ? closesAt.toISOString() : undefined,
                // Past prizes only: "First Last", or null if nobody registered
                winner: open ? undefined : fullName(ensureWinner(year, month, day)),
            };
        });

    res.json({
        year,
        month,
        now: now.toISOString(),
        opens_at: dayStart(1).toISOString(),
        closes_at: dayStart(LAST_DAY + 1).toISOString(),
        opened_days,
        prizes,
    });
}

/*  Registrations database  ------------------------------ */
// Kept at module level: if the database object is garbage collected, its statements get finalized
let db = null;
let insertRegistration = null;

async function openDatabase() {
    await fs.mkdir(path.dirname(REGISTRATIONS_PATH), { recursive: true });
    db = new DatabaseSync(REGISTRATIONS_PATH);

    // year & month are stored so the same database can be kept from one year to the next
    db.exec(`
        PRAGMA busy_timeout = 5000;
        CREATE TABLE IF NOT EXISTS registrations (
            id          INTEGER PRIMARY KEY,
            year        INTEGER NOT NULL,
            month       INTEGER NOT NULL,
            day         INTEGER NOT NULL,
            email       TEXT NOT NULL,
            first_name  TEXT NOT NULL,
            last_name   TEXT NOT NULL,
            created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
            UNIQUE (year, month, day, email)
        );
    `);

    // Every draw of a day is kept, the current winner is the last one (highest id)
    db.exec(`
        CREATE TABLE IF NOT EXISTS winners (
            id               INTEGER PRIMARY KEY,
            year             INTEGER NOT NULL,
            month            INTEGER NOT NULL,
            day              INTEGER NOT NULL,
            registration_id  INTEGER NOT NULL REFERENCES registrations(id),
            drawn_at         TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
        );
    `);

    // A second registration with the same email for the same day is ignored (changes === 0)
    insertRegistration = db.prepare(`
        INSERT INTO registrations (year, month, day, email, first_name, last_name)
        VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT DO NOTHING
    `);
}

/*  Draws  ------------------------------ */
// Current winner of a day: { registration_id, first_name, last_name } or undefined
function getWinner(year, month, day) {
    return db.prepare(`
        SELECT w.registration_id, r.first_name, r.last_name
        FROM winners w JOIN registrations r ON r.id = w.registration_id
        WHERE w.year = ? AND w.month = ? AND w.day = ?
        ORDER BY w.id DESC LIMIT 1
    `).get(year, month, day);
}

// Draw a participant who hasn't won this day's prize yet, null if there is nobody left
function drawWinner(year, month, day) {
    const candidates = db.prepare(`
        SELECT id FROM registrations
        WHERE year = ? AND month = ? AND day = ?
          AND id NOT IN (SELECT registration_id FROM winners WHERE year = ? AND month = ? AND day = ?)
    `).all(year, month, day, year, month, day);
    if (candidates.length === 0) return null;

    const { id } = candidates[randomInt(candidates.length)];
    db.prepare("INSERT INTO winners (year, month, day, registration_id) VALUES (?, ?, ?, ?)").run(year, month, day, id);
    return getWinner(year, month, day);
}

// The draw is done once registrations are closed, on the first request that needs it
// (the server is single-threaded and the database calls are synchronous: no double draw possible)
function ensureWinner(year, month, day) {
    return getWinner(year, month, day) ?? drawWinner(year, month, day);
}

const fullName = (winner) => winner ? `${winner.first_name} ${winner.last_name}` : null;

/*  Route for registering to the current day's prize  ------------------------------ */
/*
    Body: { day, email, first_name, last_name }
    201: registered | 400: invalid field | 403: registrations closed | 404: no prize | 409: already registered
*/
const cleanName = (value) => typeof value === "string" ? value.trim().replace(/\s+/g, " ") : "";
const isValidName = (name) => name.length <= NAME_MAX_LENGTH && NAME_REGEX.test(name);

async function register(req, res) {
    const body = req.body ?? {};
    const day = body.day;
    const email = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
    const first_name = cleanName(body.first_name);
    const last_name = cleanName(body.last_name);

    if (!Number.isInteger(day)) return res.status(400).json({ error: "Case invalide." });
    if (!isValidName(first_name)) return res.status(400).json({ error: "Prénom invalide." });
    if (!isValidName(last_name)) return res.status(400).json({ error: "Nom invalide." });
    if (!EMAIL_REGEX.test(email)) {
        return res.status(400).json({ error: "Utilise ton adresse mail ISEN (prenom.nom@isen-ouest.yncrea.fr)." });
    }

    let prizes_data;
    try {
        prizes_data = await loadPrizes();
    } catch (err) {
        console.error(`Error loading ${PRIZES_PATH}: ${err.message}`);
        return res.status(500).json({ error: "Impossible de charger les lots, réessaie plus tard." });
    }

    const { year, month } = prizes_data;
    if (!prizes_data.prizes.some(prize => prize.day === day)) {
        return res.status(404).json({ error: "Il n'y a pas de lot dans cette case." });
    }

    // Registrations are only open on the prize's day, from midnight to CLOSING_HOUR
    const now = serverNow();
    if (now < new Date(year, month - 1, day)) {
        return res.status(403).json({ error: "Les inscriptions pour ce lot ne sont pas encore ouvertes." });
    }
    if (now >= closingTime(year, month, day)) {
        return res.status(403).json({ error: "Les inscriptions pour ce lot sont terminées." });
    }

    const { changes } = insertRegistration.run(year, month, day, email, first_name, last_name);
    if (changes === 0) {
        return res.status(409).json({ error: "Tu es déjà inscrit(e) au tirage de ce lot." });
    }
    res.status(201).json({ status: "registered" });
}

/*  BDE routes (/bde page)  ------------------------------ */
const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));
const sha256 = (value) => createHash("sha256").update(String(value)).digest();

// Check the password, then parse the date ("YYYY-MM-DD") into req.date = { year, month, day }
async function requireBde(req, res, next) {
    if (!BDE_PASSWORD) {
        return res.status(503).json({ error: "La page BDE n'est pas configurée (BDE_PASSWORD manquant)." });
    }
    // Hashes have the same length, timingSafeEqual doesn't leak how much of the password is right
    if (!timingSafeEqual(sha256(req.body?.password ?? ""), sha256(BDE_PASSWORD))) {
        await sleep(1000); // Slows down password guessing without blocking anyone by IP
        return res.status(401).json({ error: "Mot de passe incorrect." });
    }

    const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(req.body?.date ?? "");
    if (!match) return res.status(400).json({ error: "Date invalide." });
    req.date = { year: Number(match[1]), month: Number(match[2]), day: Number(match[3]) };
    next();
}

// Excel (French) expects ";" and a BOM to read accents, a leading "'" stops formulas (=, +, -, @)
function toCsv(rows) {
    const escape = (value) => {
        let text = String(value ?? "");
        if (/^[=+\-@]/.test(text)) text = `'${text}`;
        return /[";\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
    };
    return "\uFEFF" + rows.map(row => row.map(escape).join(";")).join("\r\n") + "\r\n";
}

// Download all the participants of a day as CSV
function exportRegistrations(req, res) {
    const { year, month, day } = req.date;

    // Make sure the draw is done if registrations are closed, so the winner column is filled
    if (serverNow() >= closingTime(year, month, day)) ensureWinner(year, month, day);
    const winner = getWinner(year, month, day);

    const rows = db.prepare(`
        SELECT id, last_name, first_name, email, created_at
        FROM registrations
        WHERE year = ? AND month = ? AND day = ?
        ORDER BY created_at
    `).all(year, month, day);

    const csv = toCsv([
        ["Nom", "Prénom", "Email", "Inscription", "Gagnant"],
        ...rows.map(row => [
            row.last_name,
            row.first_name,
            row.email,
            new Date(row.created_at).toLocaleString("fr-FR"),
            row.id === winner?.registration_id ? "Oui" : "",
        ]),
    ]);

    const date = `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
    res.set("Content-Type", "text/csv; charset=utf-8");
    res.set("Content-Disposition", `attachment; filename="inscriptions-${date}.csv"`);
    res.send(csv);
}

// Draw a new winner for a past prize (if the previous one doesn't claim it)
async function redraw(req, res) {
    const { year, month, day } = req.date;

    let prizes_data;
    try {
        prizes_data = await loadPrizes();
    } catch (err) {
        console.error(`Error loading ${PRIZES_PATH}: ${err.message}`);
        return res.status(500).json({ error: "Impossible de charger les lots." });
    }

    const hasPrize = prizes_data.year === year && prizes_data.month === month
        && prizes_data.prizes.some(prize => prize.day === day);
    if (!hasPrize) return res.status(404).json({ error: "Il n'y a pas de lot à cette date." });
    if (serverNow() < closingTime(year, month, day)) {
        return res.status(403).json({ error: `Le tirage ne peut être fait qu'après la clôture des inscriptions (${CLOSING_HOUR} h).` });
    }

    // First draw if nobody visited the site since midnight, otherwise a new draw
    const previous = getWinner(year, month, day);
    const winner = previous ? drawWinner(year, month, day) : ensureWinner(year, month, day);
    if (!winner) {
        return res.status(409).json({ error: previous
            ? "Tous les participants ont déjà été tirés au sort."
            : "Personne ne s'est inscrit pour ce lot." });
    }
    res.json({ winner: fullName(winner), previous: fullName(previous) });
}

/*  Main process  ------------------------------ */
async function main() {
    // Fail fast if the prizes file is missing or invalid
    try {
        await loadPrizes();
    } catch (err) {
        console.error(`Invalid prizes file ${PRIZES_PATH}: ${err.message}`);
        process.exit(1);
    }

    try {
        await openDatabase();
    } catch (err) {
        console.error(`Unable to open the registrations database ${REGISTRATIONS_PATH}: ${err.message}`);
        process.exit(1);
    }

    const app = express();
    app.disable("x-powered-by");

    app.use((req, res, next) => {
        const start = Date.now();
        res.on("finish", () => {
            console.log(`${req.method} ${req.originalUrl} ${res.statusCode} ${Date.now() - start}ms`);
        });
        next();
    });

    app.get("/api/health", (_, res) => res.json({ status: "ok", time: serverNow() }));
    app.get("/api/available_prizes", getAvailablePrizes);
    app.post("/api/registrations", express.json({ limit: "2kb" }), register);
    app.post("/api/bde/registrations", express.json({ limit: "2kb" }), requireBde, exportRegistrations);
    app.post("/api/bde/redraw", express.json({ limit: "2kb" }), requireBde, redraw);

    app.use("/api", (_, res) => res.status(404).json({ error: "Route inconnue." }));

    app.get("/bde", (_, res) => res.sendFile(path.join(FRONTEND_DIR, "bde.html")));

    app.use("/static", express.static(FRONTEND_DIR));
    app.use("/static", express.static(path.join(FRONTEND_DIR, "static")));

    app.use((req, res) => {
        if (req.path.startsWith("/static/")) {
            return res.status(404).send("404 page not found");
        }
        res.sendFile(path.join(FRONTEND_DIR, "index.html"));
    });

    // Errors thrown by a route or by the JSON parser (malformed or too large body)
    app.use((err, req, res, _next) => {
        if (err.status >= 400 && err.status < 500) {
            return res.status(err.status).json({ error: "Requête invalide." });
        }
        console.error(`Error on ${req.method} ${req.originalUrl}: ${err.stack ?? err}`);
        res.status(500).json({ error: "Erreur du serveur, réessaie plus tard." });
    });

    app.listen(PORT, () => {
        console.log(`Server listening on http://localhost:${PORT}`);
    }).on("error", (err) => {
        console.error(`Error starting server: ${err.message}`);
        process.exit(1);
    });
}

main();
