let cached_prizes = null;

/*  Formatting date DD-MM-YYYY  ------------------------------ */
function formatDate(date) {
    const dd = String(date.getDate()).padStart(2, "0");
    const mm = String(date.getMonth() + 1).padStart(2, "0");
    return `${dd}-${mm}-${date.getFullYear()}`;
}

/* Fetch data from the API ------------------------------ */
/*
    Return a collection of Prizes that where available or are currently available:
    {
        date: "DD-MM-YYYY",
        link?: <string> // Only the day of the slot can be opened
    }

*/
const API_URL = `${document.location.protocol}//${document.location.host}/api/available_prizes`
async function fetchAvailablePrizes() {
    try {
        const response = await fetch(API_URL);

        if (!response.ok) {
            throw new Error(`HTTP error! status: ${response.status}`);
        }

        const data = await response.json();
        return data;
    } catch (error) {
        console.error("Erreur lors de l'appel API :", error);
    }
}

/* Init the DOM manipulation ------------------------------ */
function initCalendar() {
    document.querySelectorAll(".box").forEach(box => {
        box.addEventListener("click", async () => {
            // Abort if the data isn't properly loaded
            if (!cached_prizes) return;

            const year = new Date().getFullYear();
            const month = new Date().getMonth()+1;
            const dayNumber = parseInt(box.id.split("-")[1]);

            const boxDate = formatDate(new Date(year, month, dayNumber));
            const prize = cached_prizes.find(p => p.date === boxDate);

            const link = prize?.link;

            if (prize && link) {
                showModal(`Ouvre cette case en accédant au lien suivant : <a href="${link}" target="_blank">${link}</a>`);
            } else if (prize) {
                showModal("Le tirage de ce lot à déjà été fait, il n'est plus disponible !");
            } else {
                showModal("Cette case n'est pas encore disponible ou alors n'a aucun lot !<br><small>PS: Il n'y a que des lots en semaine.</small>");
            }
        });
    });
}

/* Display a popup element of the page ------------------------------ */
function showModal(message) {
    const modal = document.createElement("div");
    modal.className = "modal";
    modal.innerHTML = `
        <div class="modal-content">
            <span class="close">&times;</span>
            <p>${message}</p>
        </div>
    `;

    document.body.appendChild(modal);

    // Fermer la modale quand l'utilisateur clique sur "close"
    modal.querySelector(".close").addEventListener("click", () => {
        modal.remove();
    });

    // Fermer la modale si l'utilisateur clique à l'extérieur du contenu
    modal.addEventListener("click", (event) => {
        if (event.target === modal) {
            modal.remove();
        }
    });
}

/* Main function, cache the available prizes & interact with the DOM ------------------------------ */
async function main() {
    fetchAvailablePrizes().then(data => {
        cached_prizes = data;
    });

    document.querySelector("#year").innerText = new Date().getFullYear();
    
    document.addEventListener("DOMContentLoaded", () => {
        initCalendar();
    });

}
main();