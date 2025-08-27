# WhatsApp Bot Backend (Baileys) — No YouTube Downloader

This repo is a trimmed backend for a WhatsApp bot using `@whiskeysockets/baileys`.
The YouTube downloader/search functionality has been removed per request.

Features included:
- Persistent session using `useMultiFileAuthState`
- User pairing (generate pairing codes)
- Broadcast messages to group members
- Group info command
- Status and pairing endpoints

## Setup

1. Copy files into a project folder.
2. `npm install`
3. Create `.env` from `.env.example` (set PORT if needed).
4. Run:
   - `npm run dev` (requires nodemon) or
   - `npm start`

Ensure `auth_info/` is writable by the process (Baileys will create files after first QR login).

## API endpoints

- `GET /status` - returns bot status and active pairing requests.
- `POST /generate-code` - `{ "phoneNumber": "2547XXXXXXXX" }` → returns pairing code.
- `POST /send-message` - `{ "to": "2547XXXXXX@s.whatsapp.net", "message": "Hello" }`
- `POST /logout` - logs out the bot and deletes `auth_info`.

## Notes
- Use responsibly to avoid WhatsApp blocking for spammy behavior.
- Pairing code flow persists auth in `./user_auth_<phone>` until user connects.
- Downloads directory is unused but kept for future features.
