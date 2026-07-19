import Cookie from './cookie.js';

import { readFile, writeFile } from 'fs/promises';
import { Red, Green, Yellow } from '../../misc/console-text.js';
import { parse as parseSetCookie, splitCookiesString } from 'set-cookie-parser';
import * as cluster from '../../misc/cluster.js';
import { isCluster } from '../../config.js';

const WRITE_INTERVAL = 60000;
const VALID_SERVICES = new Set([
    'instagram',
    'instagram_bearer',
    'reddit',
    'twitter',
    'youtube',
    'vimeo_bearer',
]);

const invalidCookies = {};
let cookies = {}, dirty = false, intervalId;

function writeChanges(cookiePath) {
    if (!dirty) return;
    dirty = false;

    const cookieData = JSON.stringify({ ...cookies, ...invalidCookies }, null, 4);
    writeFile(cookiePath, cookieData).catch((e) => {
        console.warn(`${Yellow('[!]')} failed writing updated cookies to storage`);
        console.warn(e);
        clearInterval(intervalId);
        intervalId = null;
    })
}

// pasted cookie values often carry paste artifacts that are invalid JSON:
// literal newlines/tabs inside string literals, smart quotes from phone
// keyboards, non-breaking spaces — normalize them all before parsing
const parseCookieJSON = (raw) => JSON.parse(
    raw
        .replace(/[“”]/g, '"')
        .replace(/ /g, ' ')
        .replace(/[\x00-\x1f]+/g, ' ')
);

// tolerant parse of one candidate value: handles accidental wrapper
// quotes and double-encoded pastes (a JSON string containing the object)
const tryParseVariants = (val) => {
    const attempts = [val];
    if ((val.startsWith('"') && val.endsWith('"'))
        || (val.startsWith("'") && val.endsWith("'"))) {
        attempts.push(val.slice(1, -1).trim());
    }
    let error;
    for (const candidate of attempts) {
        try {
            let parsed = parseCookieJSON(candidate);
            if (typeof parsed === "string") parsed = parseCookieJSON(parsed);
            return { parsed };
        } catch (e) { error = e; }
    }
    return { error };
}

const loadCookieData = async (cookiePath) => {
    // COOKIES_JSON env var takes priority: raw JSON or base64-encoded JSON.
    // useful on hosts without a persistent filesystem (e.g. railway),
    // where shipping a cookies.json file isn't possible.
    const envData = process.env.COOKIES_JSON;
    if (envData) {
        const val = envData.trim();
        const direct = tryParseVariants(val);
        if (direct.parsed) return direct.parsed;

        // try both standard and url-safe base64 alphabets — node's standard
        // decoder silently skips '-'/'_' which shifts everything after them
        let decoded, fromB64;
        for (const candidate of [val, val.replace(/-/g, '+').replace(/_/g, '/')]) {
            decoded = Buffer.from(candidate, 'base64').toString('utf8').trim();
            fromB64 = tryParseVariants(decoded);
            if (fromB64.parsed) return fromB64.parsed;
        }

        const looksB64 = decoded.startsWith('{') || decoded.startsWith('"');
        const detail = looksB64
            ? `base64-decoded but JSON invalid: ${fromB64.error?.message}`
            : `not valid JSON: ${direct.error?.message}`;
        throw new Error(
            `COOKIES_JSON parse failed — ${detail} `
            + `(value starts with: ${JSON.stringify(val.slice(0, 16))})`
        );
    }
    return parseCookieJSON(await readFile(cookiePath, 'utf8'));
}

const setupMain = async (cookiePath) => {
    try {
        cookies = await loadCookieData(cookiePath);
        for (const serviceName in cookies) {
            if (!VALID_SERVICES.has(serviceName)) {
                console.warn(`${Yellow('[!]')} ignoring unknown service in cookie file: ${serviceName}`);
            } else if (!Array.isArray(cookies[serviceName])) {
                console.warn(`${Yellow('[!]')} ${serviceName} in cookies file is not an array, ignoring it`);
            } else if (cookies[serviceName].some(c => typeof c !== 'string')) {
                console.warn(`${Yellow('[!]')} some cookie for ${serviceName} contains non-string value in cookies file`);
            } else continue;

            invalidCookies[serviceName] = cookies[serviceName];
            delete cookies[serviceName];
        }

        // rotated cookie values can only be persisted back to a file;
        // with COOKIES_JSON they're kept in memory until restart
        if (!intervalId && cookiePath && !process.env.COOKIES_JSON) {
            intervalId = setInterval(() => writeChanges(cookiePath), WRITE_INTERVAL);
        }

        cluster.broadcast({ cookies });

        console.log(`${Green('[✓]')} cookies loaded successfully!`);
    } catch (e) {
        console.error(`${Yellow('[!]')} failed to load cookies.`);
        console.error('error:', e);
    }
}

const setupWorker = async () => {
    cookies = (await cluster.waitFor('cookies')).cookies;
}

export const loadFromFile = async (path) => {
    if (cluster.isPrimary) {
        await setupMain(path);
    } else if (cluster.isWorker) {
        await setupWorker();
    }

    dirty = false;
}

export const setup = async (path) => {
    await loadFromFile(path);

    if (isCluster) {
        const messageHandler = (message) => {
            if ('cookieUpdate' in message) {
                const { cookieUpdate } = message;

                if (cluster.isPrimary) {
                    dirty = true;
                    cluster.broadcast({ cookieUpdate });
                }

                const { service, idx, cookie } = cookieUpdate;
                cookies[service][idx] = cookie;
            }
        }

        if (cluster.isPrimary) {
            cluster.mainOnMessage(messageHandler);
        } else {
            process.on('message', messageHandler);
        }
    }
}

export function getCookie(service) {
    if (!VALID_SERVICES.has(service)) {
        console.error(
            `${Red('[!]')} ${service} not in allowed services list for cookies.`
            + ' if adding a new cookie type, include it there.'
        );
        return;
    }

    if (!cookies[service] || !cookies[service].length) return;

    const idx = Math.floor(Math.random() * cookies[service].length);

    const cookie = cookies[service][idx];
    if (typeof cookie === 'string') {
        cookies[service][idx] = Cookie.fromString(cookie);
    }

    cookies[service][idx].meta = { service, idx };
    return cookies[service][idx];
}

export function updateCookieValues(cookie, values) {
    let changed = false;

    for (const [ key, value ] of Object.entries(values)) {
        changed = cookie.set(key, value) || changed;
    }

    if (changed && cookie.meta) {
        dirty = true;
        if (isCluster) {
            const message = { cookieUpdate: { ...cookie.meta, cookie } };
            cluster.send(message);
        }
    }

    return changed;
}

export function updateCookie(cookie, headers) {
    if (!cookie) return;

    const parsed = parseSetCookie(
        splitCookiesString(headers.get('set-cookie')),
        { decodeValues: false }
    ), values = {}

    cookie.unset(parsed.filter(c => c.expires < new Date()).map(c => c.name));
    parsed.filter(c => !c.expires || c.expires > new Date()).forEach(c => values[c.name] = c.value);

    updateCookieValues(cookie, values);
}
