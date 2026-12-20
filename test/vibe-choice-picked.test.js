'use strict';
// UI note #1557: after Auto was saved, Chat's Vibe read back the cheapest model Auto may use (Claude Haiku 5.5), because
// OpenVibe.AI's choice names a real model for a chip. AI now also says what was picked (picked); the page shows that,
// so Auto stays Auto, and an older AI without picked still works.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const src = fs.readFileSync(path.join(__dirname, '..', 'server', 'rooms', 'vibe-api.js'), 'utf8');
assert.ok(src.includes('const made = mine && (mine.picked || mine.choice);'), 'what was picked first, then the chip\'s model');
assert.ok(/const choice = made && openvibe\.some\(\(o\) => o\.model === made\.model\) \? \{ model: made\.model, source: 'openvibe' \} : \{ model: 'openvibe\/auto', source: 'openvibe' \};/.test(src));
// The rule itself, as the route runs it.
const pick = (mine, openvibe) => { const made = mine && (mine.picked || mine.choice); return made && openvibe.some((o) => o.model === made.model) ? made.model : 'openvibe/auto'; };
const list = [{ model: 'openvibe/auto' }, { model: 'anthropic/claude-haiku-5.5' }, { model: 'deepseek/deepseek-chat' }];
assert.strictEqual(pick({ choice: { model: 'anthropic/claude-haiku-5.5' }, picked: { model: 'openvibe/auto' } }, list), 'openvibe/auto', 'Auto stays Auto');
assert.strictEqual(pick({ choice: { model: 'deepseek/deepseek-chat' }, picked: { model: 'deepseek/deepseek-chat' } }, list), 'deepseek/deepseek-chat', 'a model picked is that model');
assert.strictEqual(pick({ choice: { model: 'deepseek/deepseek-chat' } }, list), 'deepseek/deepseek-chat', 'an AI without picked still works');
console.log('vibe-choice-picked: Auto saved reads back as Auto');
