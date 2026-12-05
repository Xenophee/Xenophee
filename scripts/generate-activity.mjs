import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// Configuration générale

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const DAY_MS = 86_400_000;
const DAYS = 31;
const GITHUB_API_URL = 'https://api.github.com/graphql';

const DATE_LABEL = new Intl.DateTimeFormat('fr-FR', {
    day: '2-digit',
    month: 'short',
    timeZone: 'UTC',
});

const FULL_DATE = new Intl.DateTimeFormat('fr-FR', {
    day: 'numeric',
    month: 'long',
    year: 'numeric',
    timeZone: 'UTC',
});

const NUMBER = new Intl.NumberFormat('fr-FR');

const QUERY = `
    query Activity($login: String!, $from: DateTime!, $to: DateTime!) {
        user(login: $login) {
            contributionsCollection(from: $from, to: $to) {
                contributionCalendar {
                    weeks {
                        contributionDays {
                            date
                            contributionCount
                        }
                    }
                }
            }
        }
    }
`;

// Récupération et validation des contributions GitHub

// Les 31 journées UTC achevées : le jour courant, encore partiel, est exclu.
export function period(now = new Date()) {
    if (!(now instanceof Date) || !Number.isFinite(now.getTime())) {
        throw new Error('Date invalide.');
    }

    const midnight = new Date(now);
    midnight.setUTCHours(0, 0, 0, 0);

    const end = midnight.getTime();
    const start = end - DAYS * DAY_MS;

    const dates = Array.from({ length: DAYS }, (_, index) => {
        const date = new Date(start + index * DAY_MS);
        return date.toISOString().slice(0, 10);
    });

    return {
        from: new Date(start).toISOString(),
        to: new Date(end - 1).toISOString(),
        dates,
    };
}

// Ne jamais remplacer une réponse incomplète par de faux zéros.
export function normalizeCalendar(calendar, dates) {
    if (!Array.isArray(calendar?.weeks)) {
        throw new Error('Calendrier GitHub absent ou invalide.');
    }

    const expected = new Set(dates);
    const counts = new Map();

    for (const week of calendar.weeks) {
        if (!Array.isArray(week?.contributionDays)) {
            throw new Error('Semaine GitHub invalide.');
        }

        for (const entry of week.contributionDays) {
            if (!expected.has(entry?.date)) {
                continue;
            }

            if (
                !Number.isSafeInteger(entry.contributionCount) ||
                entry.contributionCount < 0 ||
                counts.has(entry.date)
            ) {
                throw new Error(`Contribution invalide ou dupliquée pour ${entry.date}.`);
            }

            counts.set(entry.date, entry.contributionCount);
        }
    }

    if (counts.size !== dates.length) {
        throw new Error(
            `Calendrier incomplet : ${counts.size}/${dates.length} jours. Dernier SVG conservé.`,
        );
    }

    return dates.map(date => ({
        date,
        count: counts.get(date),
    }));
}

export async function fetchActivity(login, token, range, fetcher = fetch) {
    if (!token?.trim()) {
        throw new Error('Jeton absent : définir GITHUB_TOKEN ou ACTIVITY_TOKEN.');
    }

    const response = await fetcher(GITHUB_API_URL, {
        method: 'POST',
        headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/json',
            Accept: 'application/json',
            'User-Agent': 'Xenophee-activity',
        },
        body: JSON.stringify({
            query: QUERY,
            variables: {
                login,
                from: range.from,
                to: range.to,
            },
        }),
        signal: AbortSignal.timeout(25_000),
    });

    if (!response.ok) {
        throw new Error(
            `API GitHub : HTTP ${response.status}. Vérifier le jeton et ses permissions.`,
        );
    }

    const payload = await response.json();

    // GraphQL peut renvoyer HTTP 200 même en cas d'erreur.
    if (payload.errors?.length) {
        const messages = payload.errors.map(error => error.message).join(' ; ');
        throw new Error(`GraphQL : ${messages}`);
    }

    const calendar = payload.data?.user?.contributionsCollection?.contributionCalendar;

    return normalizeCalendar(calendar, range.dates);
}

// Formatage des valeurs et calcul des graduations

const XML_ENTITIES = {
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&apos;',
};

function escapeXml(value) {
    return String(value).replace(/[&<>"']/g, character => XML_ENTITIES[character]);
}

function formatNumber(value) {
    return NUMBER.format(value);
}

function formatDateLabel(value) {
    return DATE_LABEL.format(new Date(`${value}T00:00:00Z`));
}

function formatFullDate(value) {
    return FULL_DATE.format(new Date(`${value}T00:00:00Z`));
}

function formatCoordinate(value) {
    return value.toFixed(2);
}

// Graduation lisible (1, 2, 5, 10, 20, 50, …), sans tronquer les données.
export function niceStep(maximum) {
    const raw = Math.max(1, maximum / 5);
    const magnitude = 10 ** Math.floor(Math.log10(raw));
    const multiplier = [1, 2, 5, 10].find(value => value * magnitude >= raw);

    return multiplier * magnitude;
}

// Génération du graphique SVG

export function renderActivity(days, { demo = false } = {}) {
    if (
        !Array.isArray(days) ||
        days.length !== DAYS ||
        days.some(day =>
            !/^\d{4}-\d{2}-\d{2}$/.test(day.date) ||
            !Number.isSafeInteger(day.count) ||
            day.count < 0
        )
    ) {
        throw new Error('Le graphique attend exactement 31 jours valides.');
    }

    // Échelle et dimensions de la zone de tracé.
    const total = days.reduce((sum, day) => sum + day.count, 0);
    const maximum = Math.max(...days.map(day => day.count));
    const step = niceStep(maximum);
    const yMax = step * 5;

    const left = 96;
    const right = 1140;
    const top = 145;
    const bottom = 328;

    const x = index => left + index * (right - left) / (DAYS - 1);
    const y = count => bottom - count / yMax * (bottom - top);

    // Tracé de la courbe et de la surface située en dessous.
    const points = days.map((day, index) => {
        const pointX = formatCoordinate(x(index));
        const pointY = formatCoordinate(y(day.count));

        return `${pointX} ${pointY}`;
    });

    const line = `M ${points.join(' L ')}`;
    const area = `${line} L ${right} ${bottom} L ${left} ${bottom} Z`;

    // Description textuelle du graphique.
    const firstDate = formatFullDate(days[0].date);
    const lastDate = formatFullDate(days.at(-1).date);
    const range = `Du ${firstDate} au ${lastDate}`;

    const dailyDescriptions = days.map(day => {
        return `${formatFullDate(day.date)} : ${formatNumber(day.count)}`;
    });

    const demoDescription = demo ? 'Données fictives de démonstration. ' : '';
    const description =
        `${demoDescription}${range} : ${formatNumber(total)} contributions GitHub. ` +
        dailyDescriptions.join(' ; ');

    // Graduations de l'axe vertical.
    const ticks = Array.from({ length: 6 }, (_, index) => index * step)
        .map(value => {
            const baseline = value === 0;
            const positionY = formatCoordinate(y(value));
            const labelY = formatCoordinate(y(value) + 5);
            const opacity = baseline ? '.72' : '.36';
            const dashArray = baseline ? '' : ' stroke-dasharray="3 6"';

            return `<g>
        <path d="M${left} ${positionY} H${right}"
              stroke="#745786"
              stroke-opacity="${opacity}"${dashArray}/>
        <text x="80" y="${labelY}" text-anchor="end" class="axis">${escapeXml(formatNumber(value))}</text>
    </g>`;
        })
        .join('\n    ');

    // Dates affichées tous les cinq jours sur l'axe horizontal.
    const dates = [0, 5, 10, 15, 20, 25, 30]
        .map(index => {
            let anchor = 'middle';

            if (index === 0) {
                anchor = 'start';
            } else if (index === DAYS - 1) {
                anchor = 'end';
            }

            const positionX = formatCoordinate(x(index));
            const label = escapeXml(formatDateLabel(days[index].date));

            return `<text x="${positionX}" y="357" text-anchor="${anchor}" class="axis">${label}</text>`;
        })
        .join('\n    ');

    // Un point par journée de contribution.
    const dots = days.map((day, index) => {
        const positionX = formatCoordinate(x(index));
        const positionY = formatCoordinate(y(day.count));
        const label = `${escapeXml(formatFullDate(day.date))} : ${formatNumber(day.count)}`;

        return `<circle cx="${positionX}" cy="${positionY}" r="3.2"
            fill="#D2B77F" stroke="#18111E" stroke-width="1">
        <title>${label}</title>
    </circle>`;
    }).join('\n    ');

    const title = `Chronique des 31 derniers jours${demo ? ' — démonstration' : ''}`;
    const source = demo
        ? 'APERÇU · DONNÉES FICTIVES'
        : 'Source : calendrier de contributions GitHub';

    return `<svg xmlns="http://www.w3.org/2000/svg"
     width="1200" height="420" viewBox="0 0 1200 420"
     role="img" aria-labelledby="title description">

    <title id="title">${title}</title>
    <desc id="description">${escapeXml(description)}</desc>

    <defs>
        <linearGradient id="area" x1="0" y1="0" x2="0" y2="1">
            <stop stop-color="#795098" stop-opacity=".62"/>
            <stop offset="1" stop-color="#795098" stop-opacity=".06"/>
        </linearGradient>

        <radialGradient id="halo" cx="1" cy="0" r=".78">
            <stop stop-color="#392747" stop-opacity=".72"/>
            <stop offset="1" stop-color="#100D14" stop-opacity="0"/>
        </radialGradient>

        <style>
            .axis {
                font-family: ui-monospace, Consolas, 'Liberation Mono', monospace;
                font-size: 15px;
                fill: #D1C3DA;
            }

            .mono {
                font-family: ui-monospace, Consolas, 'Liberation Mono', monospace;
                fill: #D2B77F;
            }

            .serif {
                font-family: Georgia, 'Liberation Serif', serif;
                fill: #EEE7EC;
            }
        </style>
    </defs>

    <!-- Fond et encadrement -->
    <rect width="1200" height="420" fill="#100D14"/>
    <rect width="1200" height="420" fill="url(#halo)"/>
    <rect x="12" y="12" width="1176" height="396"
          fill="none" stroke="#795098" stroke-opacity=".5"/>
    <path d="M24 49 V24 H79 M1176 371 V396 H1121"
          fill="none" stroke="#D2B77F" stroke-opacity=".7"/>

    <!-- En-tête et total des contributions -->
    <text x="40" y="45" class="mono" font-size="13" letter-spacing="3">EX LIBRIS · XENOPHEE</text>
    <text x="38" y="87" class="serif" font-size="38">Chronique des 31 derniers jours.</text>
    <text x="40" y="112" class="axis">${escapeXml(range)} · UTC</text>
    <text x="1140" y="78" class="serif" text-anchor="end" font-size="43">${escapeXml(formatNumber(total))}</text>
    <text x="1140" y="103" class="mono" text-anchor="end" font-size="12" letter-spacing="2">CONTRIBUTIONS</text>

    <!-- Graduations verticales -->
    ${ticks}

    <!-- Courbe des contributions -->
    <path d="${area}" fill="url(#area)"/>
    <path d="${line}" fill="none" stroke="#C49BE0" stroke-width="2.6"
          stroke-linejoin="round" stroke-linecap="round"/>

    <!-- Points quotidiens -->
    ${dots}

    <!-- Dates -->
    ${dates}

    <!-- Pied de page -->
    <path d="M40 378 H1160" stroke="#795098" stroke-opacity=".4"/>
    <text x="40" y="392" class="axis" font-size="12">${source}</text>
    <text x="1140" y="392" text-anchor="end" class="mono" font-size="12" letter-spacing="1">CHRONIQUES D’ATELIER</text>
</svg>
`;
}

// Écriture du fichier uniquement lorsque son contenu a changé.

async function writeIfChanged(path, content) {
    const previous = await readFile(path, 'utf8').catch(error => {
        if (error.code === 'ENOENT') {
            return null;
        }

        throw error;
    });

    if (previous === content) {
        return false;
    }

    await mkdir(dirname(path), { recursive: true });

    const temporaryPath = `${path}.${process.pid}.tmp`;

    // Écriture temporaire avant remplacement du dernier graphique valide.
    try {
        await writeFile(temporaryPath, content, 'utf8');
        await rename(temporaryPath, path);
    } finally {
        await rm(temporaryPath, { force: true });
    }

    return true;
}

// Point d'entrée du script

async function main() {
    const args = process.argv.slice(2);
    const demo = process.argv.includes('--demo');

    if (args.some(arg => arg !== '--demo')) {
        throw new Error('Usage : node scripts/generate-activity.mjs [--demo]');
    }

    const now = demo ? new Date('2026-12-05T12:00:00Z') : new Date();
    const range = period(now);

    const sample = [
        3, 5, 2, 9, 13, 8, 1, 4, 7, 3,
        11, 19, 13, 5, 2, 10, 16, 7, 1, 6,
        12, 18, 21, 10, 6, 2, 9, 13, 20, 14,
        8,
    ];

    const login = process.env.GITHUB_LOGIN || 'Xenophee';
    const token = process.env.ACTIVITY_TOKEN || process.env.GITHUB_TOKEN;

    const days = demo
        ? range.dates.map((date, index) => ({ date, count: sample[index] }))
        : await fetchActivity(login, token, range);

    const path = resolve(
        ROOT,
        demo ? 'preview/activity-demo.svg' : 'assets/statistics/activity.svg',
    );

    const content = renderActivity(days, { demo });
    const changed = await writeIfChanged(path, content);
    const message = changed ? 'Graphique généré' : 'Graphique inchangé';

    console.log(`${message} : ${path}`);
}

// Ne lancer le script que s'il est exécuté directement, pas lors d'un import.
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    main().catch(error => {
        console.error(error.message);
        process.exitCode = 1;
    });
}
