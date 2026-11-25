const assert = require('assert');

const GROUP_JID = '1234567890-1234567890@g.us';
const OWNER_JID = '2348108574293@s.whatsapp.net';

function makeSocket() {
  const state = {
    user: { id: '2347058967815:1@s.whatsapp.net', name: 'Forgelabs assistant' },
    sendMessage: async (jid, content) => ({ key: { id: `mock-${Date.now()}`, remoteJid: jid }, message: content }),
    sendPresenceUpdate: async () => {},
    onWhatsApp: async (jid) => [{ exists: true, jid: jid.includes('@') ? jid : `${jid}@s.whatsapp.net` }],
    groupMetadata: async (jid) => ({
      id: jid,
      subject: 'Test Group',
      participants: [
        { id: OWNER_JID, admin: 'superadmin' },
        { id: '2347058967815@s.whatsapp.net', admin: 'admin' },
        { id: '2349131918009@s.whatsapp.net' },
      ],
    }),
    groupFetchAllParticipating: async () => ({
      [GROUP_JID]: { id: GROUP_JID, subject: 'Test Group', participants: [{ id: OWNER_JID }, { id: '2347058967815@s.whatsapp.net' }] },
    }),
    groupGetInviteInfo: async () => ({ id: GROUP_JID, subject: 'Test Group', size: 2 }),
    groupAcceptInvite: async () => GROUP_JID,
    groupRequestParticipantsList: async () => [],
    groupRequestParticipantsUpdate: async () => [],
    groupParticipantsUpdate: async () => [],
    groupSettingUpdate: async () => ({}),
    groupUpdateSubject: async () => ({}),
    groupUpdateDescription: async () => ({}),
    groupInviteCode: async () => 'SIMULATIONINVITECODE1234',
    groupRevokeInvite: async () => ({}),
    groupToggleEphemeral: async () => ({}),
    groupLeave: async () => ({}),
    sendContact: async () => ({}),
    ev: { on: () => {}, off: () => {}, removeAllListeners: () => {} },
  };
  return new Proxy(state, {
    get(target, property) {
      if (property in target) return target[property];
      if (typeof property === 'symbol') return undefined;
      return async () => ({});
    },
  });
}

function sampleFor(name, schema) {
  if (Array.isArray(schema.enum) && schema.enum.length) {
    if (name === 'category' && schema.enum.includes('motivational_quote')) return 'motivational_quote';
    return schema.enum[0];
  }
  switch (schema.type) {
    case 'string':
      if (name === 'url') return 'https://127.0.0.1/simulation';
      if (name === 'invite_link') return 'ABCDEFGHIJKLMNOPQRSTUVWX';
      if (name === 'group') return 'Test Group';
      if (name === 'group_jid') return GROUP_JID;
      if (name === 'recipient') return '2349131918009';
      if (name === 'phone_number') return '2349131918009';
      if (name === 'target' || name === 'target_member') return '2349131918009';
      if (name === 'name') return 'Simulation Contact';
      if (name === 'query') return 'Ademola';
      if (name === 'message' || name === 'announcement') return 'Simulated plugin message';
      if (name === 'question') return 'Simulation poll question?';
      if (name === 'subject') return 'Simulation subject';
      if (name === 'description' || name === 'notes') return 'Simulation description';
      if (name === 'fact') return 'A non-sensitive simulated fact for unit testing.';
      if (name === 'voice_id') return 'edge-tts';
      if (name === 'provider') return 'edge-tts';
      if (name === 'plugin_name') return 'list';
      if (name === 'time') return '09:00';
      if (name === 'date') return '2027-01-01';
      if (name === 'target_type') return 'contact';
      return `simulation-${name}`;
    case 'number':
    case 'integer':
      return 1;
    case 'boolean':
      if (name === 'dry_run' || name === 'only_interacted') return true;
      return false;
    case 'array':
      return name === 'options' ? ['Option A', 'Option B'] : [];
    case 'object':
      return {};
    default:
      return null;
  }
}

function buildArgs(tool) {
  const properties = tool.parameters?.properties || {};
  const required = new Set(tool.parameters?.required || []);
  const args = {};
  for (const [name, schema] of Object.entries(properties)) {
    if (required.has(name) || ['dry_run', 'only_interacted', 'force', 'plugin_name', 'category'].includes(name)) {
      args[name] = sampleFor(name, schema);
    }
  }
  if (tool.name === 'send_voice_note') args.message = '';
  return args;
}

async function main() {
  process.env.NODE_ENV = 'test';
  const [
    { pluginRegistry },
    { audioDownloaderPlugin },
    { memoryPlugin },
    { datasetExporterPlugin },
    { webSearchPlugin },
    { videoDownloaderPlugin },
    { groupAdminPlugin },
    { documentReaderPlugin },
    { schedulerPlugin },
    { linkSummarizerPlugin },
    { conversationExportPlugin },
    { contactPlugin },
    { imageGenPlugin },
    { engagementPlugin },
    { stickerPlugin },
    { viewOncePlugin },
    { reloadPluginsTool },
    { llmClient },
    { config },
    { stickerEngine },
  ] = await Promise.all([
    import('../dist/plugins/registry.js'),
    import('../dist/plugins/audio-downloader/audio-plugin.js'),
    import('../dist/plugins/memory-search/memory-plugin.js'),
    import('../dist/learning/dataset-exporter.js'),
    import('../dist/plugins/web-search/search-plugin.js'),
    import('../dist/plugins/video-downloader/video-plugin.js'),
    import('../dist/plugins/group-admin/admin-plugin.js'),
    import('../dist/plugins/document-reader/document-plugin.js'),
    import('../dist/plugins/scheduler/scheduler-plugin.js'),
    import('../dist/plugins/link-summarizer/link-plugin.js'),
    import('../dist/plugins/export/export-plugin.js'),
    import('../dist/plugins/contact/contact-plugin.js'),
    import('../dist/plugins/image-gen/image-plugin.js'),
    import('../dist/plugins/engagement/engagement-plugin.js'),
    import('../dist/plugins/stickers/sticker-plugin.js'),
    import('../dist/plugins/view-once/view-once-plugin.js'),
    import('../dist/plugins/hot-reload.js'),
    import('../dist/agent/llm-client.js'),
    import('../dist/config/env.js'),
    import('../dist/plugins/stickers/sticker-engine.js'),
  ]);

  const originalFetch = global.fetch;
  const originalChatCompletion = llmClient.chatCompletion;
  const calls = [];
  global.fetch = async () => { throw new Error('Network disabled in plugin simulation'); };
  llmClient.chatCompletion = async () => ({
    choices: [{ message: { role: 'assistant', content: 'Simulated complete model result.' }, finish_reason: 'stop' }],
  });

  const plugins = [
    audioDownloaderPlugin, memoryPlugin, datasetExporterPlugin, webSearchPlugin,
    videoDownloaderPlugin, groupAdminPlugin, documentReaderPlugin, schedulerPlugin,
    linkSummarizerPlugin, conversationExportPlugin, contactPlugin,
    { name: 'SystemAdmin', version: '1.0.0', description: 'simulation', tools: [reloadPluginsTool] },
    imageGenPlugin, engagementPlugin, stickerPlugin, viewOncePlugin,
  ];

  try {
    for (const plugin of plugins) {
      await pluginRegistry.registerPlugin({ ...plugin, onLoad: undefined, onUnload: undefined });
    }

    const sock = makeSocket();
    schedulerPlugin.setSocket(sock);
    stickerEngine.initialize();
    const groupToolNames = new Set([
      'list_joined_groups', 'get_group_info', 'tag_all', 'kick_member', 'add_member',
      'delete_group_message', 'set_group_mode', 'promote_member', 'demote_member',
      'set_group_subject', 'set_group_description', 'get_group_invite_link',
      'revoke_group_invite_link', 'set_disappearing_messages', 'list_join_requests',
      'approve_join_request', 'reject_join_request', 'send_message_to_group', 'leave_group',
      'create_poll', 'summarize_group_discussion',
    ]);
    const ownerJid = config.bot.owners.find((value) => value.endsWith('@s.whatsapp.net')) || OWNER_JID;

    for (const tool of pluginRegistry.getAllTools()) {
      const isGroup = groupToolNames.has(tool.name);
      const chatJid = isGroup ? GROUP_JID : ownerJid;
      const sent = [];
      const ctx = {
        sock,
        chatJid,
        senderJid: ownerJid,
        senderName: 'Ademola',
        isGroup,
        rawMessage: { key: { remoteJid: chatJid, id: 'simulation-message' }, message: { conversation: 'This is a simulated test conversation.' } },
        replyText: async (text) => { sent.push(text); return { key: { id: 'mock-reply' } }; },
        sendSticker: async () => ({ key: { id: 'mock-sticker' } }),
        sendImage: async () => ({ key: { id: 'mock-image' } }),
        sendAudio: async () => ({ key: { id: 'mock-audio' } }),
        sendVideo: async () => ({ key: { id: 'mock-video' } }),
        sendContact: async () => ({ key: { id: 'mock-contact' } }),
        sendPoll: async () => ({ key: { id: 'mock-poll' } }),
      };
      const result = await pluginRegistry.executeTool(tool.name, buildArgs(tool), ctx);
      assert(result && typeof result.success === 'boolean', `${tool.name} did not return a ToolResult with a boolean success field`);
      assert(result.message === undefined || typeof result.message === 'string', `${tool.name} returned a non-string message`);
      if ((result.message || '').startsWith('Execution failed:')) {
        throw new Error(`${tool.name} escaped its handler and failed the plugin contract: ${result.message}`);
      }
      calls.push({ name: tool.name, success: result.success });
    }

    const testedGroups = new Set(plugins.map((plugin) => plugin.name));
    assert.strictEqual(testedGroups.size, 16, 'Expected all 16 registered plugin groups to be represented');
    assert(calls.length >= 70, `Expected at least 70 simulated tools, got ${calls.length}`);
    console.log(`✅ Simulated ${calls.length} registered tool calls across ${testedGroups.size} plugin groups with network and WhatsApp sends mocked.`);
    console.log(`   Tool outcomes: ${calls.filter((call) => call.success).length} success, ${calls.filter((call) => !call.success).length} expected safe failure/no-data responses.`);
  } finally {
    global.fetch = originalFetch;
    llmClient.chatCompletion = originalChatCompletion;
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
