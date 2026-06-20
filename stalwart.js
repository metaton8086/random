/**
 * stalwart.js – Stalwart Mail Server integration for staliaswarden
 *
 * Supports Stalwart v0.16 and higher, Enterprise Edition.
 *
 * IMPORTANT: Masked email is an Enterprise-only feature. It is represented
 * by the MaskedEmail JMAP object (urn:stalwart:jmap capability), which is
 * entirely distinct from Account email aliases. Earlier versions of this
 * file mistakenly tried to add masked addresses as Account.aliases entries
 * — that object only supports plain alias addresses with no description
 * and is unrelated to the masked-email feature.
 *
 * MaskedEmail fields (relevant subset):
 *   id            server-set
 *   accountId     server-set, read-only — the owning account
 *   email         server-set — the generated address (local@domain)
 *   description   mutable — free-text note ("what is this mask for")
 *   forDomain     mutable — the site the address was issued to
 *   url           mutable — optional deep link back to the integrator
 *   createdBy     mutable at create time — name of the creating application
 *   createdAt     server-set
 *   expiresAt     settable only at creation; read-only afterwards
 *   enabled       mutable — disables delivery without destroying the mask
 *   emailPrefix   write-only, creation only — request a specific local part
 *   emailDomain   write-only, creation only — request a specific domain
 *
 * Both emailPrefix and emailDomain are honoured only at creation and are
 * ignored on update. The domain must be one the account already has
 * access to (its own domain or any alias domain) — Stalwart resolves and
 * validates this server-side, so no separate Domain lookup is needed here.
 *
 * Methods: x:MaskedEmail/get, x:MaskedEmail/query, x:MaskedEmail/set
 * Permissions: sysMaskedEmailGet/Query/Create/Update/Destroy — granted to
 * end users for their own masks by default end-user roles.
 */

import axios from 'axios';
import config from './config.js';
import { log } from './logger.js';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const JMAP_USING = ['urn:ietf:params:jmap:core', 'urn:stalwart:jmap'];

/**
 * Ordered list of paths to try when fetching the JMAP session resource.
 * The session object (RFC 8620 §2) contains both the correct apiUrl and
 * the authenticated user's account IDs.
 */
const JMAP_SESSION_PATHS = ['/.well-known/jmap', '/jmap/session'];

// ---------------------------------------------------------------------------
// Session discovery
// ---------------------------------------------------------------------------

/**
 * Fetch the JMAP session object.
 *
 * Returns { apiUrl, accountId } where:
 *   apiUrl    – the absolute URL to POST JMAP method calls to
 *   accountId – the JMAP object ID of the authenticated user's primary account
 *
 * @param {string} baseUrl     Value of STALWART_URL, e.g. "https://mail.example.com/api"
 * @param {string} authHeader  e.g. "Bearer api_xxx"
 * @returns {Promise<{ apiUrl: string, accountId: string }>}
 */
async function discoverJmapSession(baseUrl, authHeader) {
  // Strip any path component so we always probe from the hostname root.
  // e.g. "https://mail.herrell.org/api" → "https://mail.herrell.org"
  const parsedBase = new URL(baseUrl);
  const origin = `${parsedBase.protocol}//${parsedBase.host}`;

  for (const path of JMAP_SESSION_PATHS) {
    const sessionUrl = `${origin}${path}`;
    try {
      log('STALWART REQUEST', `GET ${sessionUrl} (JMAP session discovery)`);
      const resp = await axios.get(sessionUrl, {
        headers: { Authorization: authHeader },
        maxRedirects: 5,
        validateStatus: (s) => s < 500,
      });

      if (resp.status === 200 && resp.data?.apiUrl) {
        const session = resp.data;
        const apiUrl = session.apiUrl;

        const accountId =
          session.primaryAccounts?.['urn:stalwart:jmap'] ??
          session.primaryAccounts?.['urn:ietf:params:jmap:core'] ??
          session.primaryAccounts?.['urn:ietf:params:jmap:mail'] ??
          (session.accounts ? Object.keys(session.accounts)[0] : null);

        if (!accountId) {
          throw new Error(
            `JMAP session at ${sessionUrl} returned apiUrl but no account IDs. ` +
              `Full session: ${JSON.stringify(session)}`
          );
        }

        log(
          'STALWART RESPONSE',
          `GET ${sessionUrl} – apiUrl: ${apiUrl}, accountId: ${accountId}`
        );
        return { apiUrl, accountId };
      }

      log(
        'INFO',
        `JMAP session not found at ${sessionUrl} (status ${resp.status}), trying next path…`
      );
    } catch (err) {
      log('INFO', `JMAP session probe failed for ${sessionUrl}: ${err.message}`);
    }
  }

  throw new Error(
    `JMAP session discovery failed for all candidate paths (tried: ${JMAP_SESSION_PATHS.map(
      (p) => origin + p
    ).join(', ')}). ` +
      `Verify that STALWART_URL points to the correct host/port and that a ` +
      `JMAP-enabled HTTP listener is configured in Stalwart.`
  );
}

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

function toAuthHeader(stalwartToken) {
  return stalwartToken.startsWith('Bearer ')
    ? stalwartToken
    : `Bearer ${stalwartToken}`;
}

function buildHttpClient(authHeader) {
  return axios.create({
    headers: {
      'Content-Type': 'application/json',
      Authorization: authHeader,
    },
  });
}

async function jmapRequest(client, apiUrl, methodCalls) {
  const requestBody = { using: JMAP_USING, methodCalls };
  log('STALWART REQUEST', `POST ${apiUrl}`, requestBody);
  const response = await client.post(apiUrl, requestBody);
  log('STALWART RESPONSE', `POST ${apiUrl} – Status: ${response.status}`, response.data);
  return response.data;
}

function extractMethodResult(jmapResponse, methodName, callId) {
  const responses = jmapResponse?.methodResponses ?? [];
  const match = responses.find(([name, , id]) => name === methodName && id === callId);

  if (!match) {
    const errorResponse = responses.find(([name, , id]) => name === 'error' && id === callId);
    if (errorResponse) {
      const err = errorResponse[1];
      throw new Error(
        `JMAP error for ${methodName} (${callId}): ${err.type} – ${err.description ?? ''}`
      );
    }
    throw new Error(
      `No JMAP response found for method '${methodName}' with callId '${callId}'. ` +
        `Full response: ${JSON.stringify(jmapResponse)}`
    );
  }

  return match[1];
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Create a new masked email address (Stalwart Enterprise's MaskedEmail
 * object) for the account associated with the supplied API key or app
 * password.
 *
 * Unlike account aliases, masked email addresses are largely server
 * generated: you request a domain (and optionally a specific local-part
 * prefix) and Stalwart returns the resulting address. There is no
 * domainId lookup to perform — Stalwart validates that the requesting
 * account has access to the domain server-side.
 *
 * @param {string}      desiredAlias   Either a bare domain ("example.com")
 *                                     or a full "local@domain" address. If a
 *                                     local part is given it is requested via
 *                                     emailPrefix (best-effort; Stalwart may
 *                                     adjust it for uniqueness). If omitted,
 *                                     Stalwart generates the local part.
 * @param {string}      stalwartToken  Stalwart API key or app password (Bearer token).
 * @param {string|null} description    Optional note describing what the mask is for.
 * @param {object}      [opts]
 * @param {string|null} [opts.forDomain]  The external site this mask is being issued to.
 * @param {string|null} [opts.url]        Optional deep link back to the integrator.
 * @param {string}      [opts.createdBy]  Name of the creating application.
 * @returns {Promise<{ email: string, id: string }>}  The generated masked address and its JMAP id.
 */
export async function addAliasToStalwart(desiredAlias, stalwartToken, description = null, opts = {}) {
  if (!stalwartToken) {
    throw new Error('Stalwart API token is required');
  }
  if (!config.stalwartUrl) {
    throw new Error(
      'STALWART_URL is not configured. Please set the STALWART_URL environment variable.'
    );
  }

  // desiredAlias may be a bare domain ("example.com") or a full address
  // ("prefix@example.com"). Parse out whichever parts were given.
  let emailPrefix = null;
  let emailDomain = desiredAlias;

  const atIndex = desiredAlias.lastIndexOf('@');
  if (atIndex > 0 && atIndex < desiredAlias.length - 1) {
    emailPrefix = desiredAlias.substring(0, atIndex);
    emailDomain = desiredAlias.substring(atIndex + 1);
  }

  const authHeader = toAuthHeader(stalwartToken);
  const client = buildHttpClient(authHeader);

  // ── 1. Discover JMAP API URL and account ID from session ─────────────────
  let apiUrl, accountId;
  try {
    ({ apiUrl, accountId } = await discoverJmapSession(config.stalwartUrl, authHeader));
  } catch (err) {
    log('ERROR', `JMAP session discovery failed: ${err.message}`);
    throw err;
  }

  // ── 2. Build the MaskedEmail/set create request ─────────────────────────
  const createFields = {
    enabled: true,
    emailDomain,
    ...(emailPrefix != null ? { emailPrefix } : {}),
    ...(description != null ? { description } : {}),
    ...(opts.forDomain != null ? { forDomain: opts.forDomain } : {}),
    ...(opts.url != null ? { url: opts.url } : {}),
    createdBy: opts.createdBy ?? 'staliaswarden',
  };

  let setResp;
  try {
    const raw = await jmapRequest(client, apiUrl, [
      [
        'x:MaskedEmail/set',
        {
          accountId,
          create: { new1: createFields },
        },
        'c1',
      ],
    ]);
    setResp = extractMethodResult(raw, 'x:MaskedEmail/set', 'c1');
  } catch (err) {
    log('ERROR', `Failed to create masked email: ${err.message}`, err.response?.data);
    throw err;
  }

  // ── 3. Check for create-time errors ──────────────────────────────────────
  const notCreated = setResp?.notCreated ?? {};
  if (notCreated.new1) {
    const problem = notCreated.new1;
    throw new Error(
      `Stalwart rejected the masked email creation for domain '${emailDomain}': ` +
        (problem.description ?? JSON.stringify(problem))
    );
  }

  const created = setResp?.created?.new1;
  if (!created || !created.email) {
    throw new Error(
      `x:MaskedEmail/set did not return a created object. Full response: ${JSON.stringify(setResp)}`
    );
  }

  const descriptionText = description ? ` (${description})` : '';
  log('INFO', `Masked email ${created.email} created for account ${accountId}${descriptionText}`);

  return { email: created.email, id: created.id };
}
