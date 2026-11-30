const API_URL = "/api/available_prizes";
const REGISTER_URL = "/api/registrations";
const EMAIL_REGEX = /^[a-z0-9-]+(\.[a-z0-9-]+)+@isen-ouest\.yncrea\.fr$/; // Same check as the server
const PROFILE_KEY = "calendrier.profile"; // { first_name, last_name, email } used to prefill the form
const REGISTERED_KEY = "calendrier.registered"; // { "<year>-<month>-<day>": email } of the registrations done
const WAKE_THRESHOLD = 30 * 1000; // A gap this long between two ticks means the device was asleep

/* Calendar state ------------------------------ */
/*
    calendar = {
        year, month,
        now,          // Server time (ISO) when the data was fetched
        opens_at,     // Day 1 at midnight (ISO)
        closes_at,    // Day after the last box at midnight (ISO)
        opened_days,  // Number of boxes whose day has started
        prizes: [{ day, name, note?, image?, open, closes_at?, winner? }]
        // open: registrations open, closes_at: end of registrations (open prize only), winner: once closed
    }
*/
let calendar = null;
let calendarPromise = null;
let fetchedDay = null; // Day of the last refresh (set when the request starts, so it's sent only once per day)
let clockOffset = 0; // Server time - client time, so the countdown doesn't rely on the user's clock

function serverNow() {
    return Date.now() + clockOffset;
}

function currentDay() {
    return new Date(serverNow()).toDateString();
}

/* Fetch data from the API ------------------------------ */
async function fetchCalendar() {
    try {
        const response = await fetch(API_URL);

        if (!response.ok) {
            throw new Error(`HTTP error! status: ${response.status}`);
        }

        const data = await response.json();
        calendar = data;
        clockOffset = Date.parse(data.now) - Date.now();
        fetchedDay = currentDay();
        document.querySelector("#year").textContent = data.year;
        updateStatus();
        return data;
    } catch (error) {
        console.error("Erreur lors de l'appel API :", error);
        return calendar; // Keep the previous data if a refresh fails (null on first load)
    }
}

// Return cached data (fetched on page load), retrying only if the last fetch failed
function getCalendar() {
    if (!calendarPromise || !calendar) {
        calendarPromise = fetchCalendar();
    }
    return calendarPromise;
}

// Refetch when a new day has started (new box) or when the open prize's registrations have closed (winner)
function refreshIfOutdated() {
    if (!calendar) return;

    const today = currentDay();
    const registrationsClosed = calendar.prizes.some(prize => prize.open && Date.parse(prize.closes_at) <= serverNow());
    if (today === fetchedDay && !registrationsClosed) return;

    fetchedDay = today;
    calendarPromise = fetchCalendar();
}

/* Countdown before day 1 & message after the last day ------------------------------ */
function formatCountdown(ms) {
    const total = Math.max(0, Math.floor(ms / 1000));
    const days = Math.floor(total / 86400);
    const hours = Math.floor((total % 86400) / 3600);
    const minutes = Math.floor((total % 3600) / 60);
    const seconds = total % 60;
    const pad = (n) => String(n).padStart(2, "0");
    return `${days} j ${pad(hours)} h ${pad(minutes)} min ${pad(seconds)} s`;
}

function updateStatus() {
    const status = document.querySelector("#status");
    if (!calendar) return;

    const now = serverNow();
    const opensAt = Date.parse(calendar.opens_at);
    const closesAt = Date.parse(calendar.closes_at);

    if (now < opensAt) {
        status.textContent = `Ouverture de la première case dans ${formatCountdown(opensAt - now)}`;
        status.hidden = false;
    } else if (now >= closesAt) {
        status.textContent = `Le calendrier de l'Avent ${calendar.year} est terminé, merci à tous d'avoir participé ! Rendez-vous l'année prochaine 🎄`;
        status.hidden = false;
    } else {
        status.hidden = true;
    }
}

/* Local storage ------------------------------ */
// Storage can be unavailable (disabled, private browsing...), the site must keep working without it
function readStorage(key) {
    try {
        const value = JSON.parse(localStorage.getItem(key));
        return value && typeof value === "object" ? value : {};
    } catch {
        return {};
    }
}

function writeStorage(key, value) {
    try {
        localStorage.setItem(key, JSON.stringify(value));
    } catch {
        // Nothing to do, the form just won't be prefilled next time
    }
}

const registrationKey = (day) => `${calendar.year}-${calendar.month}-${day}`;

function getLocalRegistration(day) {
    const email = readStorage(REGISTERED_KEY)[registrationKey(day)];
    return typeof email === "string" ? email : null;
}

function saveLocalRegistration(day, email) {
    const registered = readStorage(REGISTERED_KEY);
    registered[registrationKey(day)] = email;
    writeStorage(REGISTERED_KEY, registered);
}

/* Registration form ------------------------------ */
let registrationDay = null; // Day of the prize whose form is shown, null when hidden

function showRegisterMessage(text, kind) {
    const messageEl = document.querySelector("#register-message");
    messageEl.textContent = text;
    messageEl.dataset.kind = kind;
    messageEl.hidden = false;
}

function hideRegisterMessage() {
    const messageEl = document.querySelector("#register-message");
    messageEl.hidden = true;
    messageEl.textContent = "";
}

function showRegistration(day) {
    const form = document.querySelector("#register-form");
    registrationDay = day;
    hideRegisterMessage();

    if (day === null) {
        form.hidden = true;
        return;
    }

    // Already registered from this browser: no need to show the form again
    const registeredEmail = getLocalRegistration(day);
    if (registeredEmail) {
        form.hidden = true;
        showRegisterMessage(`Tu es inscrit(e) au tirage avec ${registeredEmail}.`, "success");
        return;
    }

    const profile = readStorage(PROFILE_KEY);
    for (const field of ["first_name", "last_name", "email"]) {
        form.elements[field].value = typeof profile[field] === "string" ? profile[field] : "";
    }
    form.hidden = false;
}

async function submitRegistration(event) {
    event.preventDefault();
    const form = event.currentTarget;
    const day = registrationDay;
    if (day === null) return;

    const data = {
        first_name: form.elements.first_name.value.trim(),
        last_name: form.elements.last_name.value.trim(),
        email: form.elements.email.value.trim().toLowerCase(),
    };

    if (!EMAIL_REGEX.test(data.email)) {
        showRegisterMessage("Utilise ton adresse mail ISEN (prenom.nom@isen-ouest.yncrea.fr).", "error");
        form.elements.email.focus();
        return;
    }

    const button = form.querySelector("button[type=submit]");
    button.disabled = true;
    hideRegisterMessage();

    try {
        const response = await fetch(REGISTER_URL, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ day, ...data }),
        });
        const result = await response.json().catch(() => ({}));

        // 409: this email was already registered (from another device for example)
        if (response.ok || response.status === 409) {
            writeStorage(PROFILE_KEY, data);
            saveLocalRegistration(day, data.email);
        }
        if (registrationDay !== day) return; // Another box was opened meanwhile

        if (response.ok || response.status === 409) {
            form.hidden = true;
            const prize = calendar.prizes.find(p => p.day === day);
            document.querySelector("#modal--text").textContent = prize?.closes_at
                ? `C'est le lot du jour ! Tirage au sort à ${closingLabel(prize)}.`
                : "C'est le lot du jour !";
            showRegisterMessage(response.ok
                ? `C'est noté, tu participes au tirage avec ${data.email} !`
                : `Tu étais déjà inscrit(e) au tirage avec ${data.email}.`, "success");
        } else {
            showRegisterMessage(result.error ?? "Une erreur est survenue, réessaie plus tard.", "error");
        }
    } catch (error) {
        console.error("Erreur lors de l'inscription :", error);
        if (registrationDay === day) showRegisterMessage("Impossible de contacter le serveur, vérifie ta connexion.", "error");
    } finally {
        button.disabled = false;
    }
}

/* Init the DOM manipulation ------------------------------ */
// "19 h", in French time whatever the device's time zone
function closingLabel(prize) {
    return new Date(prize.closes_at).toLocaleTimeString("fr-FR", { hour: "numeric", timeZone: "Europe/Paris" });
}

function boxDateLabel(day) {
    const month = new Date(calendar.year, calendar.month - 1, 1)
        .toLocaleDateString("fr-FR", { month: "long" });
    return `${day === 1 ? "1er" : day} ${month}`;
}

function initCalendar() {
    document.querySelectorAll(".box").forEach(box => {
        box.addEventListener("click", async () => {
            const data = await getCalendar();

            if (!data) {
                openModal({
                    text: "Impossible de charger le calendrier pour le moment.",
                    note: "Vérifie ta connexion puis recharge la page."
                });
                return;
            }

            const day = parseInt(box.id.split("-")[1], 10);
            const prize = data.prizes.find(p => p.day === day);

            if (prize?.open) {
                openModal({
                    title: prize.name,
                    image: prize.image,
                    text: getLocalRegistration(day)
                        ? `C'est le lot du jour ! Tirage au sort à ${closingLabel(prize)}.`
                        : `C'est le lot du jour ! Inscris-toi avant ${closingLabel(prize)} pour participer au tirage.`,
                    note: prize.note,
                    registrationDay: day
                });
            } else if (prize) {
                openModal({
                    title: prize.name,
                    image: prize.image,
                    text: prize.winner
                        ? `Le tirage a été fait, bravo à ${prize.winner} qui remporte ce lot !`
                        : "Personne ne s'était inscrit pour ce lot.",
                    note: prize.note
                });
            } else if (day <= data.opened_days) {
                openModal({
                    text: "Il n'y avait pas de lot dans cette case.",
                    note: "PS: Il n'y a que des lots en semaine."
                });
            } else {
                openModal({
                    text: `Cette case n'est pas encore disponible, reviens le ${boxDateLabel(day)} !`,
                    note: "PS: Il n'y a que des lots en semaine."
                });
            }
        });
    });

    // Close when clicking the backdrop (fallback for browsers without closedby="any")
    const modal = document.querySelector("#modal");
    modal.addEventListener("click", (event) => {
        if (event.target === modal) modal.close();
    });

    // Hide the image instead of showing a broken icon if the file is missing
    const imageEl = document.querySelector("#modal--image");
    imageEl.addEventListener("error", () => { imageEl.hidden = true; });

    document.querySelector("#register-form").addEventListener("submit", submitRegistration);
}

/* Display the native dialog of the page ------------------------------ */
function openModal({ title = null, image = null, text, note = null, registrationDay = null }) {
    const modal = document.querySelector("#modal");
    const titleEl = document.querySelector("#modal--title");
    const imageEl = document.querySelector("#modal--image");
    const textEl = document.querySelector("#modal--text");
    const noteEl = document.querySelector("#modal--note");

    titleEl.hidden = !title;
    titleEl.textContent = title ?? "";

    imageEl.hidden = !image;
    if (image) {
        imageEl.src = image;
        imageEl.alt = title ?? "";
    } else {
        imageEl.removeAttribute("src");
        imageEl.alt = "";
    }

    textEl.textContent = text;

    noteEl.hidden = !note;
    noteEl.textContent = note ?? "";

    showRegistration(registrationDay);

    if (!modal.open) modal.showModal();
}

/* Main function, cache the calendar & interact with the DOM ------------------------------ */
function main() {
    // Fallback until the API answers
    document.querySelector("#year").textContent = new Date().getFullYear();

    initCalendar();
    getCalendar();

    // Countdown tick, also detects the device waking up from sleep (timers are paused meanwhile)
    let lastTick = Date.now();
    setInterval(() => {
        if (Date.now() - lastTick > WAKE_THRESHOLD) refreshIfOutdated();
        lastTick = Date.now();
        updateStatus();
    }, 1000);

    // Every minute, check that the cached data is still up to date
    setInterval(refreshIfOutdated, 60 * 1000);

    // Tab shown again, or page restored from the browser's back/forward cache
    document.addEventListener("visibilitychange", () => {
        if (document.visibilityState === "visible") refreshIfOutdated();
    });
    window.addEventListener("pageshow", (event) => {
        if (event.persisted) refreshIfOutdated();
    });
}

// The script is loaded at the end of <body>, the DOM is already available
main();
