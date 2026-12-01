const STATE_LABELS = {
    upcoming: "À venir",
    open: "Inscriptions ouvertes",
    pending: "En attente de tirage",
    done: "Terminé",
};

/*
    calendar = { year, month, today, draws: [{ day, name, state, participants, winner }] }
    draw = { day, name, note?, image?, state, winner_id, participants: [{ id, number, first_name, last_name, email, created_at }] }
*/
let calendar = null;
let draw = null;
let selectedDay = null;
let menuParticipant = null; // Participant whose ⋮ menu is open

const $ = (selector) => document.querySelector(selector);

/* API ------------------------------ */
class SessionExpired extends Error {}

// JSON request, throws an Error with the server's message (SessionExpired on 401)
async function api(path, { method = "GET", body } = {}) {
    let response;
    try {
        response = await fetch(`/api/bde${path}`, {
            method,
            headers: body ? { "Content-Type": "application/json" } : {},
            body: body ? JSON.stringify(body) : undefined,
        });
    } catch {
        throw new Error("Impossible de contacter le serveur.");
    }

    const data = await response.json().catch(() => ({}));
    if (response.status === 401 && path !== "/login") {
        showLogin(calendar ? data.error : ""); // No message on the first visit, only if the session expired
        calendar = null;
        throw new SessionExpired();
    }
    if (!response.ok) throw new Error(data.error ?? `Erreur ${response.status}`);
    return data;
}

/* Helpers ------------------------------ */
function showMessage(messageEl, text, kind = "") {
    messageEl.textContent = text;
    messageEl.dataset.kind = kind;
    messageEl.hidden = !text;
}

const fullName = (person) => `${person.first_name} ${person.last_name}`;

function dateLabel(day, options = { weekday: "long", day: "numeric", month: "long" }) {
    return new Date(calendar.year, calendar.month - 1, day).toLocaleDateString("fr-FR", options);
}

// "14:05", with the date if the person was added on another day (e.g. by the BDE afterwards)
function registrationLabel(createdAt, day) {
    const date = new Date(createdAt);
    const time = date.toLocaleTimeString("fr-FR", { hour: "2-digit", minute: "2-digit", timeZone: "Europe/Paris" });
    const parisDay = date.toLocaleDateString("sv-SE", { timeZone: "Europe/Paris" }); // "YYYY-MM-DD"
    const pad = (n) => String(n).padStart(2, "0");
    if (parisDay === `${calendar.year}-${pad(calendar.month)}-${pad(day)}`) return time;
    return `${date.toLocaleDateString("fr-FR", { day: "numeric", month: "short", timeZone: "Europe/Paris" })} ${time}`;
}

// Locks the panel during the action, then reloads it and shows the result under the draw's actions
async function runAction(action, successMessage) {
    const panel = $("#panel");
    panel.inert = true;
    showMessage($("#draw-message"), "");
    try {
        const result = await action();
        await refresh();
        showMessage($("#draw-message"), successMessage(result), "success");
    } catch (error) {
        if (!(error instanceof SessionExpired)) showMessage($("#draw-message"), error.message, "error");
    } finally {
        panel.inert = false;
    }
}

/* Login ------------------------------ */
function showLogin(message = "") {
    $("#panel").hidden = true;
    $("#logout").hidden = true;
    $("#login").hidden = false;
    showMessage($("#login .bde--message"), message, "error");
    $("#login-form").elements.password.focus();
}

$("#login-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const form = event.currentTarget;
    const button = form.querySelector("button[type=submit]");
    button.disabled = true;
    showMessage($("#login .bde--message"), "");

    try {
        await api("/login", { method: "POST", body: { password: form.elements.password.value } });
        form.reset();
        await start();
    } catch (error) {
        showMessage($("#login .bde--message"), error.message, "error");
    } finally {
        button.disabled = false;
    }
});

$("#logout").addEventListener("click", async () => {
    await api("/logout", { method: "POST" }).catch(() => {});
    showLogin();
});

/* Days list ------------------------------ */
function renderDays() {
    const nav = $("#days");
    nav.replaceChildren(...calendar.draws.map(({ day, state, participants }) => {
        const button = document.createElement("button");
        button.className = "day";
        button.dataset.state = state;
        if (day === selectedDay) button.setAttribute("aria-current", "true");

        const date = document.createElement("span");
        date.className = "day--date";
        date.textContent = dateLabel(day, { weekday: "short", day: "numeric" });

        const info = document.createElement("span");
        info.className = "day--info";
        info.textContent = `${STATE_LABELS[state]} · ${participants}`;

        button.append(date, info);
        button.addEventListener("click", () => selectDay(day));
        return button;
    }));
}

// Today's draw if there is one, else the last started one, else the first one
function defaultDay() {
    const days = calendar.draws;
    return days.find(d => d.day === calendar.today)?.day
        ?? days.findLast(d => d.state !== "upcoming")?.day
        ?? days[0]?.day
        ?? null;
}

async function selectDay(day) {
    selectedDay = day;
    showMessage($("#draw-message"), "");
    $("#add-form").reset();
    try {
        await refresh();
    } catch (error) {
        if (!(error instanceof SessionExpired)) showMessage($("#draw-message"), error.message, "error");
    }
}

/* Draw details ------------------------------ */
function renderDraw() {
    const { day, name, image, state, winner_id, participants } = draw;
    const winner = participants.find(p => p.id === winner_id);

    $("#draw").hidden = false;
    $("#draw-date").textContent = dateLabel(day);
    $("#draw-name").textContent = name;
    $("#draw-state").textContent = STATE_LABELS[state];
    $("#draw-state").dataset.state = state;
    $("#draw-count").textContent = `${participants.length} participant${participants.length > 1 ? "s" : ""}`;
    $("#draw-csv").href = `/api/bde/draws/${day}/csv`;

    const imageEl = $("#draw-image");
    imageEl.hidden = !image;
    if (image) imageEl.src = image;
    else imageEl.removeAttribute("src");

    $("#draw-winner").textContent = winner ? `Gagnant : ${fullName(winner)}` : "Aucun gagnant";
    $(".draw--winner").dataset.hasWinner = Boolean(winner);

    // Nothing can be done before the day starts
    const started = state !== "upcoming";
    $("#draw-button").disabled = !started || participants.length === 0;
    $("#draw-button-label").textContent = winner ? "Refaire le tirage" : "Tirer au sort";
    $("#clear-winner").hidden = !winner;
    $("#add-form").hidden = !started;

    $("#no-participants").hidden = participants.length > 0;
    $("#participants").replaceChildren(...participants.map(participant => {
        const row = document.createElement("tr");
        if (participant.id === winner_id) row.className = "participants--winner";

        const cells = [
            participant.number,
            participant.last_name,
            participant.first_name,
            participant.email,
            registrationLabel(participant.created_at, day),
        ];
        for (const value of cells) {
            const cell = document.createElement("td");
            cell.textContent = value;
            row.append(cell);
        }

        const menuCell = document.createElement("td");
        const menuButton = document.createElement("button");
        menuButton.className = "icon-button";
        menuButton.setAttribute("aria-label", `Actions pour ${fullName(participant)}`);
        menuButton.innerHTML = `<span class="material-symbols-rounded" aria-hidden="true">more_vert</span>`;
        menuButton.addEventListener("click", () => openRowMenu(menuButton, participant));
        menuCell.append(menuButton);
        row.append(menuCell);
        return row;
    }));
}

// Reload the days list and the selected draw (after login and after every action)
async function refresh() {
    calendar = await api("/draws");
    if (!calendar.draws.some(d => d.day === selectedDay)) selectedDay = defaultDay();
    renderDays();

    if (selectedDay === null) {
        $("#draw").hidden = true;
        return;
    }
    draw = await api(`/draws/${selectedDay}`);
    renderDraw();
}

/* Draw actions ------------------------------ */
$("#draw-button").addEventListener("click", () => {
    const winner = draw.participants.find(p => p.id === draw.winner_id);
    const question = winner
        ? `Refaire le tirage parmi les ${draw.participants.length} participants ? ${fullName(winner)} ne sera plus le gagnant (sauf s'il est tiré à nouveau).`
        : `Tirer au sort le gagnant parmi les ${draw.participants.length} participants ?`
            + (draw.state === "open" ? " Les inscriptions seront fermées." : "");
    if (!confirm(question)) return;

    runAction(
        () => api(`/draws/${draw.day}/draw`, { method: "POST" }),
        ({ winner }) => `Gagnant tiré au sort : ${winner}.`);
});

$("#clear-winner").addEventListener("click", () => {
    const reopens = calendar.today === draw.day;
    if (!confirm(`Retirer le gagnant ? Le tirage n'aura plus de gagnant${reopens ? " et les inscriptions seront rouvertes" : ""}.`)) return;

    runAction(
        () => api(`/draws/${draw.day}/winner`, { method: "PUT", body: { id: null } }),
        () => "Le tirage n'a plus de gagnant.");
});

$("#add-form").addEventListener("submit", (event) => {
    event.preventDefault();
    const form = event.currentTarget;
    const participant = {
        first_name: form.elements.first_name.value,
        last_name: form.elements.last_name.value,
        email: form.elements.email.value,
    };

    runAction(async () => {
        await api(`/draws/${draw.day}/participants`, { method: "POST", body: participant });
        form.reset();
    }, () => `${participant.first_name.trim()} ${participant.last_name.trim()} a été ajouté(e).`);
});

/* Participant menu (⋮) ------------------------------ */
const rowMenu = $("#row-menu");

function openRowMenu(button, participant) {
    menuParticipant = participant;
    const isWinner = participant.id === draw.winner_id;
    rowMenu.querySelector(".row-menu--winner-label").textContent = isWinner ? "Retirer le gagnant" : "Définir comme gagnant";

    // Under the button, aligned on its right edge (the menu is in the top layer, positioned in the viewport)
    rowMenu.showPopover();
    const rect = button.getBoundingClientRect();
    const top = Math.min(rect.bottom + 4, window.innerHeight - rowMenu.offsetHeight - 8);
    rowMenu.style.top = `${Math.max(8, top)}px`;
    rowMenu.style.left = `${Math.max(8, rect.right - rowMenu.offsetWidth)}px`;
}

rowMenu.addEventListener("click", (event) => {
    const item = event.target.closest("button[data-action]");
    if (!item || !menuParticipant) return;
    rowMenu.hidePopover();

    const participant = menuParticipant;
    const name = fullName(participant);
    const isWinner = participant.id === draw.winner_id;

    if (item.dataset.action === "winner") {
        if (isWinner) {
            $("#clear-winner").click();
            return;
        }
        const question = `Définir ${name} comme gagnant ?`
            + (draw.winner_id ? " Le gagnant actuel sera remplacé." : "")
            + (draw.state === "open" ? " Les inscriptions seront fermées." : "");
        if (!confirm(question)) return;
        runAction(
            () => api(`/draws/${draw.day}/winner`, { method: "PUT", body: { id: participant.id } }),
            () => `${name} est le gagnant.`);
    } else if (item.dataset.action === "delete") {
        if (!confirm(`Supprimer ${name} (${participant.email}) du tirage ?${isWinner ? " C'est le gagnant actuel : le tirage n'aura plus de gagnant." : ""}`)) return;
        runAction(
            () => api(`/draws/${draw.day}/participants/${participant.id}`, { method: "DELETE" }),
            () => `${name} a été supprimé(e).`);
    }
});

/* Start ------------------------------ */
// Show the panel if the session is still valid, the login form otherwise
async function start() {
    try {
        await refresh();
    } catch (error) {
        if (!(error instanceof SessionExpired)) showLogin(error.message);
        return;
    }
    $("#login").hidden = true;
    $("#panel").hidden = false;
    $("#logout").hidden = false;
}

start();
