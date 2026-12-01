import path from "path";
import fs from "fs/promises";
import express from "express";
import dotenv from "dotenv";
import { DatabaseSync } from "node:sqlite";
import { createHash, randomBytes, randomInt, timingSafeEqual } from "crypto";

/*  Loading & processing the .env  ------------------------------ */
const dirname = import.meta.dirname;
dotenv.config({ path: path.join(dirname, ".env"), quiet: true });

const PORT = process.env.PORT || 8080;
const IS_PRODUCTION = process.env.NODE_ENV === "production";
const FRONTEND_DIR = path.join(dirname, "..", "frontend");
const LAST_DAY = 24; // Number of boxes in the calendar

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

// Password of the /bde page, the page is disabled if it isn't set
const BDE_PASSWORD = process.env.BDE_PASSWORD || null;
if (!BDE_PASSWORD) console.warn("BDE_PASSWORD is not set, the /bde page is disabled");
const SESSION_COOKIE = "bde_session";
const SESSION_DURATION = 12 * 60 * 60 * 1000; // 12 h

/*  Fake clock for testing (ignored in production)  ------------------------------ */
// FAKE_NOW=2026-12-03T12:00 starts the server's clock at that date, then time flows normally
let clockOffset = 0;
if (process.env.FAKE_NOW && !IS_PRODUCTION) {
    const fakeNow = Date.parse(process.env.FAKE_NOW);
    if (Number.isNaN(fakeNow)) {
        console.error(`FAKE_NOW is not a valid date: ${process.env.FAKE_NOW}`);
        process.exit(1);
    }
    clockOffset = fakeNow - Date.now();
    console.warn(`FAKE_NOW is set, the server's clock starts at ${new Date(fakeNow).toString()}`);
}
const serverNow = () => new Date(Date.now() + clockOffset);
const dayStart = (year, month, day) => new Date(year, month - 1, day);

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

async function loadPrizes() {
    const data = JSON.parse(await fs.readFile(PRIZES_PATH, "utf8"));
    validatePrizes(data);
    return data;
}

// Middleware: req.calendar = { year, month, prizes }
// Read on every request so prizes.json can be edited without restarting the server
async function withPrizes(req, res, next) {
    try {
        req.calendar = await loadPrizes();
    } catch (err) {
        console.error(`Error loading ${PRIZES_PATH}: ${err.message}`);
        return res.status(500).json({ error: "Impossible de charger les lots, réessaie plus tard." });
    }
    next();
}

/*  Registrations database  ------------------------------ */
// Kept at module level: if the database object is garbage collected, its statements get finalized
let db = null;
let sql = null;

async function openDatabase() {
    await fs.mkdir(path.dirname(REGISTRATIONS_PATH), { recursive: true });
    db = new DatabaseSync(REGISTRATIONS_PATH);

    // year & month are stored so the same database can be kept from one year to the next
    db.exec(`
        PRAGMA busy_timeout = 5000;
        PRAGMA foreign_keys = ON;

        CREATE TABLE IF NOT EXISTS registrations (
            id          INTEGER PRIMARY KEY,
            year        INTEGER NOT NULL,
            month       INTEGER NOT NULL,
            day         INTEGER NOT NULL,
            email       TEXT NOT NULL,
            first_name  TEXT NOT NULL,
            last_name   TEXT NOT NULL,
            created_at  TEXT NOT NULL,
            UNIQUE (year, month, day, email)
        );

        -- One row per day that has a winner, removed with the winner's registration
        CREATE TABLE IF NOT EXISTS draws (
            year       INTEGER NOT NULL,
            month      INTEGER NOT NULL,
            day        INTEGER NOT NULL,
            winner_id  INTEGER NOT NULL REFERENCES registrations(id) ON DELETE CASCADE,
            PRIMARY KEY (year, month, day)
        );
    `);

    sql = {
        // A second registration with the same email for the same day is ignored (changes === 0)
        insertRegistration: db.prepare(`
            INSERT INTO registrations (year, month, day, email, first_name, last_name, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT DO NOTHING
        `),
        deleteRegistration: db.prepare("DELETE FROM registrations WHERE id = ? AND year = ? AND month = ? AND day = ?"),
        // Ordered by registration: the position in this list is the participant's number
        participants: db.prepare(`
            SELECT id, first_name, last_name, email, created_at
            FROM registrations
            WHERE year = ? AND month = ? AND day = ?
            ORDER BY created_at, id
        `),
        countParticipants: db.prepare("SELECT COUNT(*) AS count FROM registrations WHERE year = ? AND month = ? AND day = ?"),
        winner: db.prepare(`
            SELECT r.id, r.first_name, r.last_name
            FROM draws d JOIN registrations r ON r.id = d.winner_id
            WHERE d.year = ? AND d.month = ? AND d.day = ?
        `),
        setWinner: db.prepare(`
            INSERT INTO draws (year, month, day, winner_id) VALUES (?, ?, ?, ?)
            ON CONFLICT (year, month, day) DO UPDATE SET winner_id = excluded.winner_id
        `),
        clearWinner: db.prepare("DELETE FROM draws WHERE year = ? AND month = ? AND day = ?"),
    };
}

/*  Draw state  ------------------------------ */
const getWinner = (year, month, day) => sql.winner.get(year, month, day);
const fullName = (person) => person ? `${person.first_name} ${person.last_name}` : null;

/*
    upcoming: the prize's day hasn't started
    open:     the prize's day, no winner yet, registrations are open
    pending:  the prize's day is over, no winner yet
    done:     a winner was chosen (registrations are closed)
*/
function drawState(year, month, day, now = serverNow()) {
    if (now < dayStart(year, month, day)) return "upcoming";
    if (getWinner(year, month, day)) return "done";
    return now < dayStart(year, month, day + 1) ? "open" : "pending";
}

/*  Participants validation (public form & BDE page)  ------------------------------ */
const cleanName = (value) => typeof value === "string" ? value.trim().replace(/\s+/g, " ") : "";
const isValidName = (name) => name.length <= NAME_MAX_LENGTH && NAME_REGEX.test(name);

// { participant: { email, first_name, last_name } } or { error }
function parseParticipant(body) {
    const email = typeof body?.email === "string" ? body.email.trim().toLowerCase() : "";
    const first_name = cleanName(body?.first_name);
    const last_name = cleanName(body?.last_name);

    if (!isValidName(first_name)) return { error: "Prénom invalide." };
    if (!isValidName(last_name)) return { error: "Nom invalide." };
    if (!EMAIL_REGEX.test(email)) return { error: "Utilise une adresse mail ISEN (prenom.nom@isen-ouest.yncrea.fr)." };
    return { participant: { email, first_name, last_name } };
}

// true if inserted, false if this email is already registered for this day
function addParticipant(year, month, day, { email, first_name, last_name }) {
    const { changes } = sql.insertRegistration.run(year, month, day, email, first_name, last_name, serverNow().toISOString());
    return changes > 0;
}

/*  Public routes  ------------------------------ */
/*
    GET /api/available_prizes: the calendar state, only exposing the prizes whose day has started
    {
        year, month,
        now: <ISO date>,        // Server time, the client uses it to sync its countdown
        opens_at: <ISO date>,   // Day 1 at midnight
        closes_at: <ISO date>,  // Day after the last box at midnight
        opened_days: <number>,  // Number of boxes whose day has started (0 to 24)
        prizes: [{ day, name, note?, image?, open, winner }]
        // open: registrations open, winner: "First Last" once chosen, null otherwise
    }
*/
function getAvailablePrizes(req, res) {
    const now = serverNow();
    const { year, month } = req.calendar;

    let openedDays = 0;
    while (openedDays < LAST_DAY && dayStart(year, month, openedDays + 1) <= now) openedDays++;

    const prizes = req.calendar.prizes
        .filter(prize => prize.day <= openedDays)
        .map(({ day, name, note, image }) => ({
            day,
            name,
            note,
            image,
            open: drawState(year, month, day, now) === "open",
            winner: fullName(getWinner(year, month, day)),
        }));

    res.json({
        year,
        month,
        now: now.toISOString(),
        opens_at: dayStart(year, month, 1).toISOString(),
        closes_at: dayStart(year, month, LAST_DAY + 1).toISOString(),
        opened_days: openedDays,
        prizes,
    });
}

/*
    POST /api/registrations, body: { day, email, first_name, last_name }
    201: registered | 400: invalid field | 403: registrations closed | 404: no prize | 409: already registered
*/
function register(req, res) {
    const day = req.body?.day;
    if (!Number.isInteger(day)) return res.status(400).json({ error: "Case invalide." });

    const { participant, error } = parseParticipant(req.body);
    if (error) return res.status(400).json({ error });

    const { year, month, prizes } = req.calendar;
    if (!prizes.some(prize => prize.day === day)) {
        return res.status(404).json({ error: "Il n'y a pas de lot dans cette case." });
    }

    const state = drawState(year, month, day);
    if (state === "upcoming") {
        return res.status(403).json({ error: "Les inscriptions pour ce lot ne sont pas encore ouvertes." });
    }
    if (state !== "open") {
        return res.status(403).json({ error: "Les inscriptions pour ce lot sont terminées." });
    }

    if (!addParticipant(year, month, day, participant)) {
        return res.status(409).json({ error: "Tu es déjà inscrit(e) au tirage de ce lot." });
    }
    res.status(201).json({ status: "registered" });
}

/*  BDE session  ------------------------------ */
// token -> expiry timestamp, kept in memory: restarting the server logs everyone out
const sessions = new Map();

const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));
const sha256 = (value) => createHash("sha256").update(String(value)).digest();

function readCookie(req, name) {
    const cookie = req.headers.cookie?.split(/;\s*/).find(c => c.startsWith(`${name}=`));
    return cookie?.slice(name.length + 1);
}

function cookieOptions() {
    return { httpOnly: true, sameSite: "strict", secure: IS_PRODUCTION, path: "/api/bde" };
}

async function login(req, res) {
    if (!BDE_PASSWORD) {
        return res.status(503).json({ error: "La page BDE n'est pas configurée (BDE_PASSWORD manquant)." });
    }
    // Hashes have the same length, timingSafeEqual doesn't leak how much of the password is right
    if (!timingSafeEqual(sha256(req.body?.password ?? ""), sha256(BDE_PASSWORD))) {
        await sleep(1000); // Slows down password guessing without blocking anyone by IP
        return res.status(401).json({ error: "Mot de passe incorrect." });
    }

    const token = randomBytes(32).toString("hex");
    sessions.set(token, Date.now() + SESSION_DURATION);
    res.cookie(SESSION_COOKIE, token, { ...cookieOptions(), maxAge: SESSION_DURATION });
    res.json({ status: "logged_in" });
}

function logout(req, res) {
    sessions.delete(readCookie(req, SESSION_COOKIE));
    res.clearCookie(SESSION_COOKIE, cookieOptions());
    res.json({ status: "logged_out" });
}

function requireSession(req, res, next) {
    const token = readCookie(req, SESSION_COOKIE);
    const expiresAt = sessions.get(token);
    if (!expiresAt || expiresAt < Date.now()) {
        sessions.delete(token);
        return res.status(401).json({ error: "Session expirée, reconnecte-toi." });
    }
    next();
}

/*  BDE routes  ------------------------------ */
// GET /api/bde/draws: { year, month, today, draws: [{ day, name, state, participants, winner }] }
function listDraws(req, res) {
    const { year, month, prizes } = req.calendar;
    const now = serverNow();
    const isCurrentMonth = now.getFullYear() === year && now.getMonth() + 1 === month;

    res.json({
        year,
        month,
        today: isCurrentMonth ? now.getDate() : null,
        draws: prizes
            .toSorted((a, b) => a.day - b.day)
            .map(({ day, name }) => ({
                day,
                name,
                state: drawState(year, month, day, now),
                participants: sql.countParticipants.get(year, month, day).count,
                winner: fullName(getWinner(year, month, day)),
            })),
    });
}

// Middleware of the /api/bde/draws/:day routes: req.prize, 404 if the day has no prize
function withPrize(req, res, next) {
    const day = Number(req.params.day);
    req.prize = req.calendar.prizes.find(prize => prize.day === day);
    if (!req.prize) return res.status(404).json({ error: "Il n'y a pas de lot ce jour-là." });
    next();
}

// 403 if the prize's day hasn't started (nothing to draw or register yet)
function requireStarted(req, res, next) {
    const { year, month } = req.calendar;
    if (drawState(year, month, req.prize.day) === "upcoming") {
        return res.status(403).json({ error: "Ce jour n'a pas encore commencé." });
    }
    next();
}

/*
    GET /api/bde/draws/:day
    { day, name, note?, image?, state, winner_id, participants: [{ id, number, first_name, last_name, email, created_at }] }
*/
function getDraw(req, res) {
    const { year, month } = req.calendar;
    const { day, name, note, image } = req.prize;

    res.json({
        day,
        name,
        note,
        image,
        state: drawState(year, month, day),
        winner_id: getWinner(year, month, day)?.id ?? null,
        participants: sql.participants.all(year, month, day).map((row, i) => ({ number: i + 1, ...row })),
    });
}

// POST /api/bde/draws/:day/participants, body: { email, first_name, last_name }
function createParticipant(req, res) {
    const { participant, error } = parseParticipant(req.body);
    if (error) return res.status(400).json({ error });

    const { year, month } = req.calendar;
    if (!addParticipant(year, month, req.prize.day, participant)) {
        return res.status(409).json({ error: "Cette adresse mail est déjà inscrite à ce tirage." });
    }
    res.status(201).json({ status: "registered" });
}

// DELETE /api/bde/draws/:day/participants/:id (if it's the winner, the draw goes back to "no winner")
function deleteParticipant(req, res) {
    const { year, month } = req.calendar;
    const { changes } = sql.deleteRegistration.run(Number(req.params.id), year, month, req.prize.day);
    if (changes === 0) return res.status(404).json({ error: "Participant introuvable." });
    res.json({ status: "deleted" });
}

// POST /api/bde/draws/:day/draw: random winner among all the participants (the current winner included)
function draw(req, res) {
    const { year, month } = req.calendar;
    const { day } = req.prize;

    const participants = sql.participants.all(year, month, day);
    if (participants.length === 0) {
        return res.status(409).json({ error: "Personne n'est inscrit à ce tirage." });
    }
    const winner = participants[randomInt(participants.length)];
    sql.setWinner.run(year, month, day, winner.id);
    res.json({ winner: fullName(winner) });
}

// PUT /api/bde/draws/:day/winner, body: { id } to choose the winner, { id: null } for "no winner"
function setWinner(req, res) {
    const { year, month } = req.calendar;
    const { day } = req.prize;
    const id = req.body?.id;

    if (id === null) {
        sql.clearWinner.run(year, month, day);
        return res.json({ winner: null });
    }

    const winner = sql.participants.all(year, month, day).find(participant => participant.id === id);
    if (!winner) return res.status(404).json({ error: "Participant introuvable." });
    sql.setWinner.run(year, month, day, winner.id);
    res.json({ winner: fullName(winner) });
}

// Excel (French) expects ";" and a BOM to read accents, a leading "'" stops formulas (=, +, -, @)
function toCsv(rows) {
    const escape = (value) => {
        let text = String(value ?? "");
        if (/^[=+\-@]/.test(text)) text = `'${text}`;
        return /[";\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
    };
    return "﻿" + rows.map(row => row.map(escape).join(";")).join("\r\n") + "\r\n";
}

// GET /api/bde/draws/:day/csv: the participants of the day
function exportCsv(req, res) {
    const { year, month } = req.calendar;
    const { day } = req.prize;
    const winnerId = getWinner(year, month, day)?.id;

    const csv = toCsv([
        ["N°", "Nom", "Prénom", "Email", "Inscription", "Gagnant"],
        ...sql.participants.all(year, month, day).map((row, i) => [
            i + 1,
            row.last_name,
            row.first_name,
            row.email,
            new Date(row.created_at).toLocaleString("fr-FR", { timeZone: "Europe/Paris" }),
            row.id === winnerId ? "Oui" : "",
        ]),
    ]);

    const date = `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
    res.set("Content-Type", "text/csv; charset=utf-8");
    res.set("Content-Disposition", `attachment; filename="inscriptions-${date}.csv"`);
    res.send(csv);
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

    const json = express.json({ limit: "2kb" });

    app.get("/api/health", (_, res) => res.json({ status: "ok", time: serverNow() }));
    app.get("/api/available_prizes", withPrizes, getAvailablePrizes);
    app.post("/api/registrations", json, withPrizes, register);

    // BDE: everything except login requires a session
    const bde = express.Router();
    bde.post("/login", json, login);
    bde.post("/logout", logout);
    bde.use(requireSession, withPrizes);
    bde.get("/draws", listDraws);

    const drawRoutes = express.Router({ mergeParams: true });
    drawRoutes.use(withPrize);
    drawRoutes.get("/", getDraw);
    drawRoutes.get("/csv", exportCsv);
    drawRoutes.post("/participants", requireStarted, json, createParticipant);
    drawRoutes.delete("/participants/:id", deleteParticipant);
    drawRoutes.post("/draw", requireStarted, draw);
    drawRoutes.put("/winner", requireStarted, json, setWinner);
    bde.use("/draws/:day", drawRoutes);

    app.use("/api/bde", bde);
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
