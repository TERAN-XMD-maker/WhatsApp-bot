require('dotenv').config();

const express = require('express');
const { makeWASocket, DisconnectReason, useMultiFileAuthState, fetchLatestBaileysVersion } = require('@whiskeysockets/baileys');
const { Boom } = require('@hapi/boom');
const cors = require('cors');
const fs = require('fs');
const path = require('path');

const app = express();
const PORT = process.env.PORT || 3000;

// Middleware
app.use(cors());
app.use(express.json());
app.use('/downloads', express.static('downloads'));

// Global variables
let sock = null;
let isConnected = false;
let sessionId = null;
let activePairingRequests = new Map(); // Store pairing requests

// Ensure downloads directory exists (kept for compatibility)
if (!fs.existsSync('./downloads')) {
    fs.mkdirSync('./downloads');
}

// Helper: sleep
function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

// Initialize WhatsApp connection for the bot
async function connectToWhatsApp() {
    try {
        const { state, saveCreds } = await useMultiFileAuthState('./auth_info');
        const { version, isLatest } = await fetchLatestBaileysVersion();

        console.log(`Using WA v${version.join('.')}, isLatest: ${isLatest}`);

        sock = makeWASocket({
            version,
            printQRInTerminal: false,
            mobile: false,
            auth: {
                creds: state.creds,
                keys: state.keys,
            },
            browser: ['WhatsApp Bot', 'Chrome', '1.0.0'],
            markOnlineOnConnect: true,
        });

        sock.ev.on('connection.update', async (update) => {
            const { connection, lastDisconnect } = update;

            if (connection === 'close') {
                const lastError = lastDisconnect?.error;
                const shouldReconnect = !(lastError && lastError.output && lastError.output.statusCode === DisconnectReason.loggedOut);
                console.log('Connection closed due to ', lastDisconnect?.error, ', reconnecting ', shouldReconnect);

                isConnected = false;

                if (shouldReconnect) {
                    // small delay before reconnecting
                    setTimeout(() => connectToWhatsApp(), 2000);
                }
            } else if (connection === 'open') {
                console.log('WhatsApp bot connection opened');
                isConnected = true;
                sessionId = Math.random().toString(36).substring(2, 10).toUpperCase();
                console.log(`Bot is ready! Session ID: ${sessionId}`);
            }
        });

        sock.ev.on('creds.update', saveCreds);

        // Handle incoming messages
        sock.ev.on('messages.upsert', async (m) => {
            const message = m.messages && m.messages[0];
            if (!message) return;
            if (!message.key.fromMe && message.message) {
                await handleIncomingMessage(message);
            }
        });
    } catch (err) {
        console.error('connectToWhatsApp error:', err);
        // try reconnect after delay
        setTimeout(connectToWhatsApp, 5000);
    }
}

// Generate pairing code for users who want to connect
async function generateUserPairingCode(phoneNumber) {
    try {
        const { state, saveCreds } = await useMultiFileAuthState(`./user_auth_${phoneNumber}`);
        const { version } = await fetchLatestBaileysVersion();

        const userSock = makeWASocket({
            version,
            printQRInTerminal: false,
            mobile: false,
            auth: {
                creds: state.creds,
                keys: state.keys,
            },
            browser: ['User WhatsApp', 'Chrome', '1.0.0'],
        });

        const cleanNumber = phoneNumber.replace(/[^\d]/g, '');
        // requestPairingCode is Baileys helper — ensure your Baileys version supports it
        const code = await userSock.requestPairingCode(cleanNumber);

        activePairingRequests.set(phoneNumber, {
            code: code,
            socket: userSock,
            timestamp: Date.now(),
            phoneNumber: cleanNumber
        });

        userSock.ev.on('connection.update', async (update) => {
            const { connection } = update;

            if (connection === 'open') {
                console.log(`User ${cleanNumber} connected successfully!`);

                try {
                    await userSock.sendMessage(`${cleanNumber}@s.whatsapp.net`, {
                        text: `🎉 Welcome to the bot! You are now connected.\n\nType !help to see available commands.`
                    });
                } catch (err) {
                    console.warn('Failed to send welcome to paired user:', err);
                }

                activePairingRequests.delete(phoneNumber);

                // Close temporary socket after a short wait — main bot (if desired) will continue using its session
                setTimeout(() => {
                    try { userSock.end(); } catch (e) {}
                }, 5000);
            } else if (connection === 'close') {
                console.log(`User ${cleanNumber} connection closed`);
                activePairingRequests.delete(phoneNumber);
            }
        });

        userSock.ev.on('creds.update', saveCreds);

        console.log(`Generated pairing code: ${code} for user ${cleanNumber}`);
        return code;
    } catch (error) {
        console.error('Error generating user pairing code:', error);
        throw error;
    }
}

// Handle incoming messages and commands
async function handleIncomingMessage(message) {
    const messageText = message.message?.conversation || message.message?.extendedTextMessage?.text || '';
    const from = message.key.remoteJid;
    const isGroup = typeof from === 'string' && from.endsWith('@g.us');

    if (!messageText || !messageText.startsWith('!')) return;

    const command = messageText.slice(1).split(' ')[0].toLowerCase();
    const args = messageText.slice(1).split(' ').slice(1);

    try {
        switch (command) {
            case 'help':
                await sendHelpMessage(from);
                break;

            case 'broadcast':
                if (!isGroup) {
                    await sock.sendMessage(from, { text: 'This command can only be used in groups!' });
                    return;
                }
                if (args.length === 0) {
                    await sock.sendMessage(from, { text: 'Please provide a message to broadcast. Usage: !broadcast <message>' });
                    return;
                }
                await broadcastToGroupMembers(from, args.join(' '));
                break;

            case 'groupinfo':
                if (!isGroup) {
                    await sock.sendMessage(from, { text: 'This command can only be used in groups!' });
                    return;
                }
                await sendGroupInfo(from);
                break;

            default:
                await sock.sendMessage(from, { text: 'Unknown command. Type !help for available commands.' });
        }
    } catch (error) {
        console.error('Error handling command:', error);
        try { await sock.sendMessage(from, { text: 'An error occurred while processing your command.' }); } catch (e){}
    }
}

// Help message
async function sendHelpMessage(from) {
    const helpText = `
🤖 *WhatsApp Bot Commands*

📝 *General Commands:*
• !help - Show this help message
• !groupinfo - Get group information (groups only)

📢 *Group Commands:*
• !broadcast <message> - Send message to all group members

*Note:* All commands start with '!' prefix
    `;
    await sock.sendMessage(from, { text: helpText });
}

// Broadcast message to all group members
async function broadcastToGroupMembers(groupId, message) {
    try {
        const groupMetadata = await sock.groupMetadata(groupId);
        const participants = groupMetadata.participants || [];

        await sock.sendMessage(groupId, { text: `📢 Broadcasting message to ${participants.length} members...` });

        let successCount = 0;
        let failCount = 0;

        for (const participant of participants) {
            try {
                const participantId = participant.id;
                if (participantId !== (sock.user && sock.user.id)) {
                    await sock.sendMessage(participantId, {
                        text: `📢 *Broadcast from ${groupMetadata.subject}:*\n\n${message}`
                    });
                    successCount++;
                }
                // Add delay to avoid rate limiting
                await sleep(1000);
            } catch (error) {
                console.error(`Failed to send to ${participant.id}:`, error);
                failCount++;
            }
        }

        await sock.sendMessage(groupId, {
            text: `✅ Broadcast completed!\n📤 Sent: ${successCount}\n❌ Failed: ${failCount}`
        });

    } catch (error) {
        console.error('Broadcast error:', error);
        try { await sock.sendMessage(groupId, { text: '❌ Failed to broadcast message.' }); } catch (e){}
    }
}

// Get group info
async function sendGroupInfo(groupId) {
    try {
        const groupMetadata = await sock.groupMetadata(groupId);

        const infoText = `
📊 *Group Information*

📝 *Name:* ${groupMetadata.subject}
👥 *Members:* ${groupMetadata.participants.length}
📅 *Created:* ${new Date((groupMetadata.creation || 0) * 1000).toDateString()}
🏷️ *ID:* ${groupId}
📋 *Description:* ${groupMetadata.desc || 'No description'}

👑 *Admins:*
${(groupMetadata.participants || [])
    .filter(p => p.admin)
    .map(p => `• @${(p.id || '').split('@')[0]}`)
    .join('\n') || 'None'}
        `;

        await sock.sendMessage(groupId, { text: infoText });
    } catch (error) {
        console.error('Group info error:', error);
        try { await sock.sendMessage(groupId, { text: '❌ Failed to get group information.' }); } catch (e){}
    }
}

// API Routes
app.get('/status', (req, res) => {
    res.json({
        connected: isConnected,
        sessionId: sessionId,
        activePairingRequests: Array.from(activePairingRequests.values()).map(r => ({
            phoneNumber: r.phoneNumber,
            code: r.code,
            timestamp: r.timestamp
        }))
    });
});

app.post('/generate-code', async (req, res) => {
    try {
        const { phoneNumber } = req.body;

        if (!phoneNumber) {
            return res.status(400).json({ error: 'Phone number is required' });
        }

        const code = await generateUserPairingCode(phoneNumber);
        res.json({ success: true, pairingCode: code });
    } catch (error) {
        console.error('Generate code error:', error);
        res.status(500).json({ error: 'Failed to generate pairing code' });
    }
});

app.post('/send-message', async (req, res) => {
    try {
        const { to, message } = req.body;

        if (!isConnected) {
            return res.status(400).json({ error: 'Bot is not connected' });
        }
        if (!to || !message) {
            return res.status(400).json({ error: 'to and message are required' });
        }

        await sock.sendMessage(to, { text: message });
        res.json({ success: true, message: 'Message sent successfully' });
    } catch (error) {
        console.error('Send message error:', error);
        res.status(500).json({ error: 'Failed to send message' });
    }
});

app.post('/logout', async (req, res) => {
    try {
        if (sock) {
            try { await sock.logout(); } catch (e){}
        }

        // Clean up auth files
        if (fs.existsSync('./auth_info')) {
            fs.rmSync('./auth_info', { recursive: true, force: true });
        }

        isConnected = false;
        sessionId = null;

        res.json({ success: true, message: 'Logged out successfully' });
    } catch (error) {
        console.error('Logout error:', error);
        res.status(500).json({ error: 'Failed to logout' });
    }
});

// Start server
app.listen(PORT, () => {
    console.log(`Server running on port ${PORT}`);
    connectToWhatsApp();
});
