# SIP ordering agent

Experimental headless SIP voice agent. It registers a SIP extension, answers
one incoming call at a time, streams caller audio to Gemini Live and returns
the generated voice to the call. It looks up the number in the SIP `To` address
in Firestore and uses the matching business name in the greeting. It does
**not** access menus, take payments or
place orders. It does not save call audio or transcripts.

The Android PJSIP bridge in Sybil Phone is not reused: this service uses the
Node.js `zerosip` SIP/RTP engine. This is an early prototype, not a
production-ready replacement for PJSIP.

## Requirements and limitations

- Node.js 22 or later, and a platform supported by `zerosip`'s native addon.
- A dedicated extension on a PBX reachable over a trusted, private network.
  The current engine binding uses UDP SIP and unencrypted RTP; do not expose
  it directly to the internet. Restrict SIP and RTP access with network
  controls. The application does not authenticate incoming SIP requests.
- Bind to a specific local IPv4 address reachable by the PBX. NAT traversal,
  TLS, SRTP, IPv6 and a separate SIP authentication username are not
  supported in this prototype.
- The PBX must offer PCMU, PCMA and telephone-event payload 101, with PCMU
  preferred over PCMA and a `sendrecv` audio stream. Other offers are rejected.
  RTP uses a dynamically allocated UDP port. No jitter buffer, packet
  loss concealment, call transfer, reconnection or concurrent calls.
- A Gemini Live model enabled for the API key. Model and voice availability
  depend on the Google account; configure them if the defaults are unavailable.
- Google Application Default Credentials with read access to Firestore
  `Clients` documents and write access to each client's `AITokens/summary`
  and its `history`. Set `GOOGLE_APPLICATION_CREDENTIALS` to the path of a
  service-account JSON file in `.env`, or provide credentials through the host
  environment. Keep production credentials outside the project and do not
  commit them. The local `serviceAccountKey.json` is ignored by Git.
- A FreePBX machine-to-machine API client with `gql:core:read:did`,
  `gql:core:write:did`, `gql:framework:read:modules` and
  `gql:framework:write:modules` scopes. The last two also grant other module
  operations; they are required to start and monitor Apply Config. Use HTTPS
  where possible. HTTP exposes the client secret and access token on the network.
- Caller audio is sent to Google. Inform callers and meet applicable consent,
  privacy and retention requirements before routing calls to this service.

## Setup

```sh
npm install
cp .env.example .env
# Fill in .env; keep credentials private.
npm start
```

The service loads `.env` automatically. Environment variables already set
outside the file take precedence; `.env` is optional when using those variables.
Set `SIP_BIND_ADDRESS` to this host's actual interface address, `SIP_DOMAIN`
to the extension's SIP domain and `SIP_REGISTRAR` to the PBX registrar URI.
The authentication username must match `SIP_EXTENSION`. Route an internal PBX
extension to this account. `SIP_EXTENSION` must be `300`. Restrict outbound
calling on the account.

Set `FREEPBX_BASE_URL` to the PBX web origin, including its port (for example
`http://192.168.0.155:8085`), and set `FREEPBX_CLIENT_ID` and `FREEPBX_KEY`
to the machine-to-machine client ID and secret. Keep `.env` private.

The service maintains a Firestore realtime cache of `Clients`. The listener reads
full documents, but retains only the name, number and SIP-agent flag. For each client
with `enableSIPAgent: true` and a valid NZ `companyNumber`, it creates a
FreePBX inbound route using the national-format DID and the custom destination
`sip-agent-did,s,1`, named `SIP Agent Preserve DID`. This destination must be
registered in FreePBX with Return disabled, and its custom dialplan must pass
the original `${FROM_DID}` as the request user when dialing extension 300.
Route settings exposed by GraphQL match the existing 092815915 route; other
FreePBX settings are not exposed by this API and use FreePBX's defaults.
Managed descriptions are exactly
`sip-ordering-agent:<Firestore client ID>`. An existing route without that
description is never adopted or changed, including the original template
route. Conflicting DIDs, duplicate enabled-client numbers and invalid values
are logged and skipped. Managed routes with an unexpected destination are also
skipped instead of overwritten. Disabling or deleting a client, or clearing its number,
removes its managed route; changing its number updates that route.
The startup log reports when the cache is initialized and the total and
SIP-enabled client counts; subsequent snapshots report updated counts.

For matched calls, Gemini Live usage metadata is recorded in the existing client
AI usage history as `sip_call`, at NZ$4 per million total tokens. A failed
write or an unmatched call is logged; usage cannot be attributed without a
matched client. Billing depends on the client's existing AI-costing flag and
the invoice path's AI rules. Check Gemini usage reporting and logs before
relying on these records for production invoices.

To configure the custom destination in FreePBX, append the following to
`extensions_custom.conf` using Config Edit, without replacing existing content:

```asterisk
[sip-agent-did]
exten => s,1,NoOp(SIP agent DID forwarding)
 same => n,Set(SIP_AGENT_DID=${FILTER(0-9,${FROM_DID})})
 same => n,GotoIf($["${SIP_AGENT_DID}" = ""]?invalid)
 same => n,Dial(${PJSIP_DIAL_CONTACTS(300,,${SIP_AGENT_DID})},30)
 same => n,Hangup()
 same => n(invalid),Hangup()
```

In Custom Destinations, register target `sip-agent-did,s,1` with description
`SIP Agent Preserve DID` and Return set to No. Submit and Apply Config.
This only defines a destination; the agent updates its own tagged routes.

The service reconciles on cache changes and retries every minute. It applies
FreePBX configuration after route changes, **including any unrelated PBX
changes already pending**, and verifies the asynchronous reload result.
Reload state is kept in `.freepbx-sync-state.json` so a restart can resume a
pending reload; do not delete it while a reload is pending. Run only one
instance of this service per PBX. Concurrent manual edits to the same route
are unsupported; the service checks for changes before modifying a route, but
the FreePBX API does not provide an atomic ownership check.

For business-specific greetings, configure the PBX to preserve the original
dialled number in the SIP `To` URI. Each corresponding Firestore `Clients`
document must have a unique `companyNumber` and a non-empty `companyName`.
Numbers are compared in international format; local numbers are interpreted as
New Zealand numbers. A missing, invalid or unmatched number gets a generic
greeting. Duplicate matches or Firebase errors reject the call instead of
choosing a business. Lookups use the realtime cache; a failed or not-yet-ready
cache rejects number-based lookups until the listener reconnects. Greeting
matching remains independent of `enableSIPAgent`.

Use Ctrl+C or SIGTERM to stop. Registration expires on the PBX after its
configured expiry; the prototype does not explicitly unregister on shutdown.
When Gemini cannot connect or a session fails, the call is rejected or ended
rather than claiming success. No fallback destination is configured.

Do not use this prototype for real customer calls until it has been validated
end-to-end with the actual PBX, codecs, network and Gemini account.
