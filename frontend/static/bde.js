const passwordInput = document.querySelector("#password");

/* Helpers ------------------------------ */
function showMessage(form, text, kind) {
    const messageEl = form.parentElement.querySelector(".bde--message");
    messageEl.textContent = text;
    messageEl.dataset.kind = kind;
    messageEl.hidden = !text;
}

// "YYYY-MM-DD" of today (+ offset in days), in local time like the date inputs
function localDate(offsetDays = 0) {
    const date = new Date();
    date.setDate(date.getDate() + offsetDays);
    const pad = (n) => String(n).padStart(2, "0");
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function formatDate(value) {
    const [year, month, day] = value.split("-").map(Number);
    return new Date(year, month - 1, day).toLocaleDateString("fr-FR", { day: "numeric", month: "long" });
}

async function postBde(url, date) {
    let response;
    try {
        response = await fetch(url, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ password: passwordInput.value, date }),
        });
    } catch {
        throw new Error("Impossible de contacter le serveur.");
    }

    if (!response.ok) {
        const body = await response.json().catch(() => ({}));
        throw new Error(body.error ?? `Erreur ${response.status}`);
    }
    return response;
}

// Common submit logic: password check, button disabled during the request, error display
function handleForm(form, action) {
    form.addEventListener("submit", async (event) => {
        event.preventDefault();
        const date = form.elements.date.value;

        if (!passwordInput.value) {
            showMessage(form, "Entre le mot de passe BDE.", "error");
            passwordInput.focus();
            return;
        }

        const button = form.querySelector("button[type=submit]");
        button.disabled = true;
        showMessage(form, "", "");
        try {
            await action(date);
        } catch (error) {
            showMessage(form, error.message, "error");
        } finally {
            button.disabled = false;
        }
    });
}

/* Participants CSV ------------------------------ */
const exportForm = document.querySelector("#export-form");
exportForm.elements.date.value = localDate();

handleForm(exportForm, async (date) => {
    const response = await postBde("/api/bde/registrations", date);
    const blob = await response.blob();
    const filename = /filename="([^"]+)"/.exec(response.headers.get("Content-Disposition") ?? "")?.[1]
        ?? `inscriptions-${date}.csv`;

    const link = document.createElement("a");
    link.href = URL.createObjectURL(blob);
    link.download = filename;
    link.click();
    URL.revokeObjectURL(link.href);

    showMessage(exportForm, `Fichier ${filename} téléchargé.`, "success");
});

/* New draw ------------------------------ */
const redrawForm = document.querySelector("#redraw-form");
redrawForm.elements.date.value = localDate(-1);

handleForm(redrawForm, async (date) => {
    if (!confirm(`Tirer un nouveau gagnant pour le lot du ${formatDate(date)} ? Le gagnant actuel ne sera plus affiché sur le site.`)) {
        return;
    }

    const response = await postBde("/api/bde/redraw", date);
    const { winner, previous } = await response.json();
    showMessage(redrawForm, previous
        ? `Nouveau gagnant : ${winner} (à la place de ${previous}).`
        : `Gagnant : ${winner}.`, "success");
});
