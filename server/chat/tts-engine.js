/**
 * OpenVibe.Chat — Server-Side TTS Engine (moved from OpenVibe.Live, W6; settings are read
 * through live-context — they stay rows of Live's site_settings in this wave)
 *
 * Synthesizes speech audio using multiple providers:
 *   1. Google Cloud TTS (Standard, WaveNet, Neural2, Studio, Journey)
 *   2. Amazon Polly (Standard, Neural, Long-form, Generative)
 *   3. espeak-ng (local, free fallback)
 *
 * Returns base64-encoded audio (MP3 or WAV) for client playback.
 * Ported from an earlier companion app's tts-engine.js + voice-system.js.
 */
const { execFile, execFileSync } = require('child_process');
const https = require('https');
const crypto = require('crypto');
const path = require('path');
const fs = require('fs');
const os = require('os');
const db = require('../db/database');
// Site settings are Live's (site_settings); read through the Live context projection.
const ctx = require('../live-context');
// Owner settings (chat.voices): the admin panel's value wins, the env is the fallback, the Live site setting last.
const owner = require('../settings');

// ── Voice Catalog ─────────────────────────────────────────────
// Every voice available on the platform — combines the companion app's
// VOICE_CATALOG (72) with OpenVibe.Live cosmetic voices.
// engine: 'espeak-ng' | 'google-cloud' | 'amazon-polly' | 'browser'
const VOICE_CATALOG = {
    // ── espeak-ng voices ──────────────────────────────────────
    gary:           { name: 'Gary',              emoji: '🔊', engine: 'espeak-ng', rarity: 'common',    tier: 1, params: { voice: 'en',            pitch: 50,  speed: 160 } },
    brenda:         { name: 'Brenda',            emoji: '👩', engine: 'espeak-ng', rarity: 'common',    tier: 1, params: { voice: 'en+f1',         pitch: 50,  speed: 155 } },
    chadbot:        { name: 'ChadBot',           emoji: '💪', engine: 'espeak-ng', rarity: 'common',    tier: 1, params: { voice: 'en+m1',         pitch: 35,  speed: 180 } },
    karen:          { name: 'Karen',             emoji: '💅', engine: 'espeak-ng', rarity: 'common',    tier: 1, params: { voice: 'en+f2',         pitch: 65,  speed: 170 } },
    squeakmaster:   { name: 'SqueakMaster',      emoji: '🐭', engine: 'espeak-ng', rarity: 'common',    tier: 1, params: { voice: 'en+f3',         pitch: 99,  speed: 200 } },
    bigchungus:     { name: 'BigChungus',        emoji: '🐰', engine: 'espeak-ng', rarity: 'common',    tier: 1, params: { voice: 'en+m7',         pitch: 1,   speed: 90  } },
    tweaker:        { name: 'Tweaker',           emoji: '⚡', engine: 'espeak-ng', rarity: 'common',    tier: 1, params: { voice: 'en+m1',         pitch: 60,  speed: 320 } },
    grandpa:        { name: 'GrandpaJoe',        emoji: '👴', engine: 'espeak-ng', rarity: 'common',    tier: 1, params: { voice: 'en+m4',         pitch: 25,  speed: 85  } },
    crackhead:      { name: 'CrackheadCarl',     emoji: '💊', engine: 'espeak-ng', rarity: 'uncommon',  tier: 2, params: { voice: 'en+m5',         pitch: 80,  speed: 250 } },
    ghostgirl:      { name: 'GhostGirl',         emoji: '👻', engine: 'espeak-ng', rarity: 'uncommon',  tier: 2, params: { voice: 'en+whisper',    pitch: 70,  speed: 120 } },
    robotoverlord:  { name: 'RobotOverlord',     emoji: '🤖', engine: 'espeak-ng', rarity: 'uncommon',  tier: 2, params: { voice: 'en+m3',         pitch: 10,  speed: 130 } },
    sassybitch:     { name: 'SassyBitch',        emoji: '💁', engine: 'espeak-ng', rarity: 'uncommon',  tier: 2, params: { voice: 'en+f5',         pitch: 75,  speed: 165 } },
    demon:          { name: 'DemonLord',         emoji: '👹', engine: 'espeak-ng', rarity: 'uncommon',  tier: 2, params: { voice: 'en+croak',      pitch: 1,   speed: 70  } },
    helium:         { name: 'HeliumHuffer',      emoji: '🎈', engine: 'espeak-ng', rarity: 'uncommon',  tier: 2, params: { voice: 'en+f4',         pitch: 99,  speed: 250 } },
    britbong:       { name: 'BritBong',          emoji: '🇬🇧', engine: 'espeak-ng', rarity: 'uncommon',  tier: 2, params: { voice: 'en-gb-x-rp',   pitch: 45,  speed: 145 } },
    yeehaw:         { name: 'YeeHaw',            emoji: '🤠', engine: 'espeak-ng', rarity: 'uncommon',  tier: 2, params: { voice: 'en-us',         pitch: 30,  speed: 100 } },
    neckbeard:      { name: 'Neckbeard9000',     emoji: '🧔', engine: 'espeak-ng', rarity: 'uncommon',  tier: 2, params: { voice: 'en+m6',         pitch: 20,  speed: 130, gap: 5 } },
    crybaby:        { name: 'CryBaby',           emoji: '😭', engine: 'espeak-ng', rarity: 'uncommon',  tier: 2, params: { voice: 'en+f1',         pitch: 90,  speed: 110 } },
    scotsman:       { name: 'McScreamy',         emoji: '🏴', engine: 'espeak-ng', rarity: 'uncommon',  tier: 2, params: { voice: 'en-gb-scotland', pitch: 40,  speed: 175 } },
    alien:          { name: 'Zorp',              emoji: '👽', engine: 'espeak-ng', rarity: 'uncommon',  tier: 2, params: { voice: 'en+m5',         pitch: 99,  speed: 60,  gap: 15 } },
    gigachad:       { name: 'GigaChad',          emoji: '🏋️', engine: 'espeak-ng', rarity: 'rare',      tier: 3, params: { voice: 'en+m2',         pitch: 15,  speed: 140 } },
    uwu:            { name: 'UwUBot',            emoji: '🌸', engine: 'espeak-ng', rarity: 'rare',      tier: 3, params: { voice: 'en+f3',         pitch: 85,  speed: 190 } },
    nyc:            { name: 'BrooklynRage',      emoji: '🗽', engine: 'espeak-ng', rarity: 'uncommon',  tier: 2, params: { voice: 'en-us-nyc',     pitch: 55,  speed: 185 } },
    french:         { name: 'LeBaguette',        emoji: '🇫🇷', engine: 'espeak-ng', rarity: 'uncommon',  tier: 2, params: { voice: 'fr-fr',         pitch: 50,  speed: 150 } },
    german:         { name: 'HansGetZeFlammenwerfer', emoji: '🇩🇪', engine: 'espeak-ng', rarity: 'uncommon', tier: 2, params: { voice: 'de',      pitch: 35,  speed: 140 } },
    russian:        { name: 'ComradeBot',        emoji: '🇷🇺', engine: 'espeak-ng', rarity: 'uncommon',  tier: 2, params: { voice: 'ru',           pitch: 30,  speed: 135 } },
    japanese:       { name: 'SenpaiNotice',      emoji: '🇯🇵', engine: 'espeak-ng', rarity: 'rare',      tier: 3, params: { voice: 'ja',           pitch: 60,  speed: 150 } },
    slowmo:         { name: 'SlowMoDave',        emoji: '🐌', engine: 'espeak-ng', rarity: 'rare',      tier: 3, params: { voice: 'en+m2',         pitch: 40,  speed: 50  } },
    glitch:         { name: 'GlitchFiend',       emoji: '📟', engine: 'espeak-ng', rarity: 'rare',      tier: 3, params: { voice: 'en+m3',         pitch: 50,  speed: 160, gap: 20 } },
    void:           { name: 'VoidScreamer',      emoji: '🕳️', engine: 'espeak-ng', rarity: 'epic',      tier: 4, params: { voice: 'en+croak',      pitch: 1,   speed: 200 } },
    ascended:       { name: 'Ascended',          emoji: '✨', engine: 'espeak-ng', rarity: 'epic',      tier: 4, params: { voice: 'en+whisper',    pitch: 50,  speed: 300 } },
    omega:          { name: 'OMEGA',             emoji: '🔴', engine: 'espeak-ng', rarity: 'legendary', tier: 5, params: { voice: 'en+m7',         pitch: 1,   speed: 400 } },

    // Achievement espeak voices
    chatterbox:     { name: 'Chatterbox',        emoji: '💬', engine: 'espeak-ng', rarity: 'rare',      tier: 3, params: { voice: 'en+m2',         pitch: 60,  speed: 220 } },
    warlord:        { name: 'WarLord',           emoji: '⚔️', engine: 'espeak-ng', rarity: 'rare',      tier: 3, params: { voice: 'en+m7',         pitch: 10,  speed: 110 } },
    degenking:      { name: 'DegenKing',         emoji: '👑', engine: 'espeak-ng', rarity: 'rare',      tier: 3, params: { voice: 'en+m5',         pitch: 75,  speed: 195 } },
    fisherman:      { name: 'OldManSea',         emoji: '🎣', engine: 'espeak-ng', rarity: 'rare',      tier: 3, params: { voice: 'en+m4',         pitch: 30,  speed: 95  } },
    // A Live skill-mastery voice (vs_mine_dwarf_lord): deep and slow.
    vs_mine_dwarf_lord: { name: 'DwarfLord',      emoji: '⛏️', engine: 'espeak-ng', rarity: 'legendary', tier: 5, params: { voice: 'en+m7',         pitch: 5,   speed: 120 } },
    coinlord:       { name: 'CoinLord',          emoji: '💰', engine: 'espeak-ng', rarity: 'rare',      tier: 3, params: { voice: 'en+m6',         pitch: 40,  speed: 150 } },

    // ── Google Cloud TTS voices ───────────────────────────────
    // Standard
    gc_smooth_operator: { name: 'SmoothOperator',  emoji: '🎤', engine: 'google-cloud', rarity: 'rare', tier: 3, cloudVoice: { name: 'en-US-Standard-D', gender: 'MALE',   locale: 'en-US' } },
    gc_silicon_sally:   { name: 'SiliconSally',    emoji: '🎤', engine: 'google-cloud', rarity: 'rare', tier: 3, cloudVoice: { name: 'en-US-Standard-C', gender: 'FEMALE', locale: 'en-US' } },
    gc_brit_butler:     { name: 'BritButler',      emoji: '🎤', engine: 'google-cloud', rarity: 'rare', tier: 3, cloudVoice: { name: 'en-GB-Standard-B', gender: 'MALE',   locale: 'en-GB' } },
    gc_lady_london:     { name: 'LadyLondon',      emoji: '🎤', engine: 'google-cloud', rarity: 'rare', tier: 3, cloudVoice: { name: 'en-GB-Standard-A', gender: 'FEMALE', locale: 'en-GB' } },
    gc_down_under:      { name: 'DownUnder',        emoji: '🎤', engine: 'google-cloud', rarity: 'rare', tier: 3, cloudVoice: { name: 'en-AU-Standard-B', gender: 'MALE',   locale: 'en-AU' } },
    gc_sheila:          { name: 'Sheila',           emoji: '🎤', engine: 'google-cloud', rarity: 'rare', tier: 3, cloudVoice: { name: 'en-AU-Standard-A', gender: 'FEMALE', locale: 'en-AU' } },
    gc_mumbai_mike:     { name: 'MumbaiMike',       emoji: '🎤', engine: 'google-cloud', rarity: 'rare', tier: 3, cloudVoice: { name: 'en-IN-Standard-B', gender: 'MALE',   locale: 'en-IN' } },
    gc_news_anchor:     { name: 'NewsAnchor',       emoji: '🎤', engine: 'google-cloud', rarity: 'rare', tier: 3, cloudVoice: { name: 'en-US-Standard-J', gender: 'MALE',   locale: 'en-US' } },
    gc_podcast_girl:    { name: 'PodcastGirl',      emoji: '🎤', engine: 'google-cloud', rarity: 'rare', tier: 3, cloudVoice: { name: 'en-US-Standard-H', gender: 'FEMALE', locale: 'en-US' } },
    // WaveNet
    gc_wave_daddy:      { name: 'WaveDaddy',        emoji: '🎵', engine: 'google-cloud', rarity: 'epic', tier: 4, cloudVoice: { name: 'en-US-Wavenet-D',  gender: 'MALE',   locale: 'en-US' } },
    gc_wave_queen:      { name: 'WaveQueen',        emoji: '🎵', engine: 'google-cloud', rarity: 'epic', tier: 4, cloudVoice: { name: 'en-US-Wavenet-F',  gender: 'FEMALE', locale: 'en-US' } },
    gc_wave_brit:       { name: 'WaveBrit',         emoji: '🎵', engine: 'google-cloud', rarity: 'epic', tier: 4, cloudVoice: { name: 'en-GB-Wavenet-B',  gender: 'MALE',   locale: 'en-GB' } },
    gc_wave_aussie:     { name: 'WaveAussie',       emoji: '🎵', engine: 'google-cloud', rarity: 'epic', tier: 4, cloudVoice: { name: 'en-AU-Wavenet-B',  gender: 'MALE',   locale: 'en-AU' } },
    // Neural2
    gc_neural_chad:     { name: 'NeuralChad',       emoji: '🧠', engine: 'google-cloud', rarity: 'epic', tier: 4, cloudVoice: { name: 'en-US-Neural2-D',  gender: 'MALE',   locale: 'en-US' } },
    gc_neural_diva:     { name: 'NeuralDiva',       emoji: '🧠', engine: 'google-cloud', rarity: 'epic', tier: 4, cloudVoice: { name: 'en-US-Neural2-F',  gender: 'FEMALE', locale: 'en-US' } },
    gc_neural_brit_f:   { name: 'NeuralLady',       emoji: '🧠', engine: 'google-cloud', rarity: 'epic', tier: 4, cloudVoice: { name: 'en-GB-Neural2-A',  gender: 'FEMALE', locale: 'en-GB' } },
    gc_neural_aussie_f: { name: 'NeuralSheila',     emoji: '🧠', engine: 'google-cloud', rarity: 'epic', tier: 4, cloudVoice: { name: 'en-AU-Neural2-A',  gender: 'FEMALE', locale: 'en-AU' } },
    // Studio
    gc_studio_m:        { name: 'StudioAlpha',       emoji: '🎙️', engine: 'google-cloud', rarity: 'legendary', tier: 5, cloudVoice: { name: 'en-US-Studio-Q',   gender: 'MALE',   locale: 'en-US' } },
    gc_studio_f:        { name: 'StudioDiva',        emoji: '🎙️', engine: 'google-cloud', rarity: 'legendary', tier: 5, cloudVoice: { name: 'en-US-Studio-O',   gender: 'FEMALE', locale: 'en-US' } },
    // Journey
    gc_journey_sage:    { name: 'JourneySage',       emoji: '🗺️', engine: 'google-cloud', rarity: 'mythic', tier: 6, cloudVoice: { name: 'en-US-Journey-D',  gender: 'MALE',   locale: 'en-US' } },
    gc_journey_oracle:  { name: 'JourneyOracle',     emoji: '🗺️', engine: 'google-cloud', rarity: 'mythic', tier: 6, cloudVoice: { name: 'en-US-Journey-F',  gender: 'FEMALE', locale: 'en-US' } },
    // One of a kind (2026-10-22): Josh's Vegas Announcer, a deep, unhurried Neural2 voice.
    voice_vegas:        { name: 'VegasAnnouncer',    emoji: '🎙️', engine: 'google-cloud', rarity: 'mythic', tier: 6, cloudVoice: { name: 'en-US-Neural2-J',  gender: 'MALE',   locale: 'en-US', pitch: -4.0, speakingRate: 0.9 } },
    // One of a kind (2026-10-23): 2fat's Bass Boss, the deepest Neural2 voice there is (pitch -8).
    voice_twofat:       { name: 'BassBoss',          emoji: '🎛️', engine: 'google-cloud', rarity: 'mythic', tier: 6, cloudVoice: { name: 'en-US-Neural2-D',  gender: 'MALE',   locale: 'en-US', pitch: -8.0, speakingRate: 1.0 } },
    gc_journey_whisper: { name: 'JourneyWhisper',    emoji: '🗺️', engine: 'google-cloud', rarity: 'mythic', tier: 6, cloudVoice: { name: 'en-US-Journey-O',  gender: 'FEMALE', locale: 'en-US' } },

    // ── Amazon Polly voices ───────────────────────────────────
    // Standard
    pl_joanna_std:      { name: 'PollyJoanna',      emoji: '🎤', engine: 'amazon-polly', rarity: 'rare', tier: 3, pollyVoice: { voiceId: 'Joanna',   engine: 'standard', locale: 'en-US' }, googleStandIn: { name: 'en-US-Standard-F', gender: 'FEMALE', locale: 'en-US' } },
    pl_matthew_std:     { name: 'PollyMatt',         emoji: '🎤', engine: 'amazon-polly', rarity: 'rare', tier: 3, pollyVoice: { voiceId: 'Matthew',  engine: 'standard', locale: 'en-US' }, googleStandIn: { name: 'en-US-Standard-B', gender: 'MALE', locale: 'en-US' } },
    pl_amy_std:         { name: 'PollyAmy',          emoji: '🎤', engine: 'amazon-polly', rarity: 'rare', tier: 3, pollyVoice: { voiceId: 'Amy',      engine: 'standard', locale: 'en-GB' }, googleStandIn: { name: 'en-GB-Standard-C', gender: 'FEMALE', locale: 'en-GB' } },
    pl_brian_std:       { name: 'PollyBrian',        emoji: '🎤', engine: 'amazon-polly', rarity: 'rare', tier: 3, pollyVoice: { voiceId: 'Brian',    engine: 'standard', locale: 'en-GB' }, googleStandIn: { name: 'en-GB-Standard-D', gender: 'MALE', locale: 'en-GB' } },
    pl_olivia_std:      { name: 'PollyOlivia',       emoji: '🎤', engine: 'amazon-polly', rarity: 'rare', tier: 3, pollyVoice: { voiceId: 'Olivia',   engine: 'standard', locale: 'en-AU' }, googleStandIn: { name: 'en-AU-Standard-C', gender: 'FEMALE', locale: 'en-AU' } },
    pl_ivy_std:         { name: 'PollyIvy',          emoji: '🎤', engine: 'amazon-polly', rarity: 'rare', tier: 3, pollyVoice: { voiceId: 'Ivy',      engine: 'standard', locale: 'en-US' }, googleStandIn: { name: 'en-US-Standard-G', gender: 'FEMALE', locale: 'en-US' } },
    pl_joey_std:        { name: 'PollyJoey',         emoji: '🎤', engine: 'amazon-polly', rarity: 'rare', tier: 3, pollyVoice: { voiceId: 'Joey',     engine: 'standard', locale: 'en-US' }, googleStandIn: { name: 'en-US-Standard-I', gender: 'MALE', locale: 'en-US' } },
    pl_kendra_std:      { name: 'PollyKendra',       emoji: '🎤', engine: 'amazon-polly', rarity: 'rare', tier: 3, pollyVoice: { voiceId: 'Kendra',   engine: 'standard', locale: 'en-US' }, googleStandIn: { name: 'en-US-Standard-E', gender: 'FEMALE', locale: 'en-US' } },
    // Neural
    pl_joanna_neural:   { name: 'NeuralJoanna',     emoji: '🧠', engine: 'amazon-polly', rarity: 'epic', tier: 4, pollyVoice: { voiceId: 'Joanna',   engine: 'neural',   locale: 'en-US' }, googleStandIn: { name: 'en-US-Neural2-C', gender: 'FEMALE', locale: 'en-US' } },
    pl_matthew_neural:  { name: 'NeuralMatt',        emoji: '🧠', engine: 'amazon-polly', rarity: 'epic', tier: 4, pollyVoice: { voiceId: 'Matthew',  engine: 'neural',   locale: 'en-US' }, googleStandIn: { name: 'en-US-Neural2-A', gender: 'MALE', locale: 'en-US' } },
    pl_ruth_neural:     { name: 'NeuralRuth',        emoji: '🧠', engine: 'amazon-polly', rarity: 'epic', tier: 4, pollyVoice: { voiceId: 'Ruth',     engine: 'neural',   locale: 'en-US' }, googleStandIn: { name: 'en-US-Neural2-E', gender: 'FEMALE', locale: 'en-US' } },
    pl_stephen_neural:  { name: 'NeuralStephen',     emoji: '🧠', engine: 'amazon-polly', rarity: 'epic', tier: 4, pollyVoice: { voiceId: 'Stephen',  engine: 'neural',   locale: 'en-US' }, googleStandIn: { name: 'en-US-Neural2-I', gender: 'MALE', locale: 'en-US' } },
    pl_amy_neural:      { name: 'NeuralAmy',         emoji: '🧠', engine: 'amazon-polly', rarity: 'epic', tier: 4, pollyVoice: { voiceId: 'Amy',      engine: 'neural',   locale: 'en-GB' }, googleStandIn: { name: 'en-GB-Neural2-C', gender: 'FEMALE', locale: 'en-GB' } },
    pl_arthur_neural:   { name: 'NeuralArthur',      emoji: '🧠', engine: 'amazon-polly', rarity: 'epic', tier: 4, pollyVoice: { voiceId: 'Arthur',   engine: 'neural',   locale: 'en-GB' }, googleStandIn: { name: 'en-GB-Neural2-B', gender: 'MALE', locale: 'en-GB' } },
    pl_danielle_neural: { name: 'NeuralDanielle',    emoji: '🧠', engine: 'amazon-polly', rarity: 'epic', tier: 4, pollyVoice: { voiceId: 'Danielle', engine: 'neural',   locale: 'en-US' }, googleStandIn: { name: 'en-US-Neural2-G', gender: 'FEMALE', locale: 'en-US' } },
    pl_gregory_neural:  { name: 'NeuralGregory',     emoji: '🧠', engine: 'amazon-polly', rarity: 'epic', tier: 4, pollyVoice: { voiceId: 'Gregory',  engine: 'neural',   locale: 'en-US' }, googleStandIn: { name: 'en-US-Wavenet-B', gender: 'MALE', locale: 'en-US' } },
    pl_kevin_neural:    { name: 'NeuralKevin',       emoji: '🧠', engine: 'amazon-polly', rarity: 'epic', tier: 4, pollyVoice: { voiceId: 'Kevin',    engine: 'neural',   locale: 'en-US' }, googleStandIn: { name: 'en-US-Wavenet-I', gender: 'MALE', locale: 'en-US' } },
    // Long-form
    pl_danielle_long:   { name: 'LongDanielle',     emoji: '📖', engine: 'amazon-polly', rarity: 'legendary', tier: 5, pollyVoice: { voiceId: 'Danielle', engine: 'long-form', locale: 'en-US' }, googleStandIn: { name: 'en-US-Wavenet-H', gender: 'FEMALE', locale: 'en-US' } },
    pl_gregory_long:    { name: 'LongGregory',      emoji: '📖', engine: 'amazon-polly', rarity: 'legendary', tier: 5, pollyVoice: { voiceId: 'Gregory',  engine: 'long-form', locale: 'en-US' }, googleStandIn: { name: 'en-US-Wavenet-J', gender: 'MALE', locale: 'en-US' } },
    pl_ruth_long:       { name: 'LongRuth',         emoji: '📖', engine: 'amazon-polly', rarity: 'legendary', tier: 5, pollyVoice: { voiceId: 'Ruth',     engine: 'long-form', locale: 'en-US' }, googleStandIn: { name: 'en-US-Wavenet-C', gender: 'FEMALE', locale: 'en-US' } },
    // Generative
    pl_matthew_gen:     { name: 'GenMatt',           emoji: '🌟', engine: 'amazon-polly', rarity: 'mythic', tier: 6, pollyVoice: { voiceId: 'Matthew',  engine: 'generative', locale: 'en-US' }, googleStandIn: { name: 'en-US-Wavenet-A', gender: 'MALE', locale: 'en-US' } },
    pl_ruth_gen:        { name: 'GenRuth',           emoji: '🌟', engine: 'amazon-polly', rarity: 'mythic', tier: 6, pollyVoice: { voiceId: 'Ruth',     engine: 'generative', locale: 'en-US' }, googleStandIn: { name: 'en-US-Wavenet-E', gender: 'FEMALE', locale: 'en-US' } },

    // ── Browser-only voices (Self TTS — no server synthesis) ──
    voice_default:  { name: 'Default',    emoji: '🔊', engine: 'browser', rarity: 'common', tier: 0, browserVoice: { pitch: 1.0, rate: 1.0 } },
    voice_deep:     { name: 'Deep',       emoji: '🎵', engine: 'browser', rarity: 'common', tier: 1, browserVoice: { pitch: 0.6, rate: 0.9 } },
    voice_chipmunk: { name: 'Chipmunk',   emoji: '🐿️', engine: 'browser', rarity: 'common', tier: 1, browserVoice: { pitch: 1.8, rate: 1.3 } },
    voice_robot:    { name: 'Robot',      emoji: '🤖', engine: 'browser', rarity: 'common', tier: 2, browserVoice: { pitch: 0.8, rate: 1.0 } },
    voice_whisper:  { name: 'Whisper',    emoji: '🤫', engine: 'browser', rarity: 'common', tier: 2, browserVoice: { pitch: 1.1, rate: 0.7 } },
    voice_demon:    { name: 'Demon',      emoji: '😈', engine: 'browser', rarity: 'uncommon', tier: 3, browserVoice: { pitch: 0.3, rate: 0.6 } },
};

// Voices nobody gets for nothing: the ones an achievement earns, and the two that belong to one person each (never
// listed to anybody else). Every other voice our own server speaks (espeak-ng, and the voice_* ones it renders with
// espeak) costs nothing, so it is free for everybody; cloud voices stay things to have.
const EARNED_VOICES = new Set(['chatterbox', 'warlord', 'degenking', 'fisherman', 'vs_mine_dwarf_lord', 'coinlord']);
const PERSONAL_VOICES = new Set(['voice_vegas', 'voice_twofat']);
const isServerVoice = (v) => !!v && (v.engine === 'espeak-ng' || v.engine === 'browser');
/** server | google | gemini | amazon: who speaks the voice. */
function voiceKind(id) {
    const v = VOICE_CATALOG[id];
    if (/^gm_/.test(id)) return 'gemini';
    return isServerVoice(v) ? 'server' : v && v.engine === 'amazon-polly' ? 'amazon' : 'google';
}
const isFreeVoice = (id) => Object.prototype.hasOwnProperty.call(VOICE_CATALOG, id) && isServerVoice(VOICE_CATALOG[id]) && !EARNED_VOICES.has(id) && !PERSONAL_VOICES.has(id);

/** A few words on how a voice sounds, from its definition ("Deep, slow, man, British"). */
const ACCENTS = { 'en-gb': 'British', 'en-gb-x-rp': 'British', 'en-gb-scotland': 'Scottish', 'en-us': 'American', 'en-us-nyc': 'New York',
    'en-au': 'Australian', 'en-in': 'Indian', fr: 'French', 'fr-fr': 'French', de: 'German', ru: 'Russian', ja: 'Japanese' };
const CLOUD_TIERS = { Standard: 'plain', Wavenet: 'smooth', Neural2: 'natural', Studio: 'studio quality', Journey: 'warm and lively',
    standard: 'plain', neural: 'natural', 'long-form': 'calm, for long reads', generative: 'lifelike' };
function voiceSound(v) {
    let words = [];
    if (isServerVoice(v)) {
        const bv = v.browserVoice;
        const p = bv ? { voice: 'en', pitch: (bv.pitch == null ? 1 : bv.pitch) * 50, speed: (bv.rate == null ? 1 : bv.rate) * 175 } : (v.params || {});
        const [lang, variant = ''] = String(p.voice || 'en').toLowerCase().split('+');
        words = [p.pitch <= 20 ? 'very deep' : p.pitch <= 35 ? 'deep' : p.pitch >= 90 ? 'squeaky' : p.pitch >= 70 ? 'high' : '',
            p.speed <= 70 ? 'very slow' : p.speed <= 110 ? 'slow' : p.speed >= 300 ? 'very fast' : p.speed >= 200 ? 'fast' : '',
            p.gap >= 10 ? 'choppy' : '', variant === 'whisper' ? 'whispering' : variant === 'croak' ? 'croaky' : /^f/.test(variant) ? 'woman' : 'man',
            ACCENTS[lang] || '', 'robot voice'];
    } else {
        const c = v.cloudVoice || v.googleStandIn || {};
        const tier = v.pollyVoice ? v.pollyVoice.engine : (String(c.name || '').split('-')[2] || '');
        const locale = String((v.pollyVoice && v.pollyVoice.locale) || c.locale || '').toLowerCase();
        words = [CLOUD_TIERS[tier] || 'natural', c.gender === 'FEMALE' ? 'woman' : 'man', ACCENTS[locale] || ''];
    }
    const out = words.filter(Boolean).join(', ');
    return out.charAt(0).toUpperCase() + out.slice(1);
}

// ── Rarity colors ─────────────────────────────────────────────
const RARITY_COLORS = {
    common:    '#aaaaaa',
    uncommon:  '#44ff44',
    rare:      '#4488ff',
    epic:      '#aa44ff',
    legendary: '#ff8800',
    mythic:    '#ff2222',
};

// ── TTS Settings Cache ────────────────────────────────────────
let _settingsCache = null;
let _settingsCacheTime = 0;
const SETTINGS_CACHE_TTL = 30_000; // 30s

/** How much of a message TTS reads when nothing chose another length: all of it (the owner, 2026-12-03: "it doesnt
 *  read out their full tts message when its long it gets cut off"). */
const DEFAULT_TTS_MAX_LENGTH = 1000;

function getTTSSettings() {
    const now = Date.now();
    if (_settingsCache && (now - _settingsCacheTime) < SETTINGS_CACHE_TTL) return _settingsCache;
    _settingsCache = {
        enabled:               ctx.getSetting('tts_enabled') !== false,
        // Exchange TTS: cloud voices synthesize through AI's POST /v1/audio/speech instead of the
        // providers directly (M26 step 3 — the shared speech system; an Exchange failure falls back
        // to local espeak, never direct). Unset means ON when Chat can sign for AI (its service
        // clientSecret); the owner's switch (chat.voices tts_through_exchange) and the old
        // tts_exchange site setting still win when set, either way.
        exchange:              (() => { const v = owner.value('tts_through_exchange', 'CHAT_TTS_EXCHANGE', ctx.getSetting('tts_exchange')); if (v === undefined || v === null || v === '') { try { return !!require('../config').oauth.clientSecret; } catch { return false; } } return v === true || v === 'true' || v === 1 || v === '1'; })(),
        // Characters a month Chat may send to Google itself (12-10, the owner's $10 Google Cloud cap; tts-meter.js).
        googleMonthlyChars:    (() => { const n = Number(owner.value('google_tts_monthly_chars', 'CHAT_GOOGLE_TTS_MONTHLY_CHARS', 1000000)); return Number.isFinite(n) && n >= 0 ? Math.floor(n) : 1000000; })(),
        provider:              ctx.getSetting('tts_provider') || 'espeak-ng',
        googleApiKey:          ctx.getSetting('tts_google_api_key') || '',
        googleServiceAccount:  owner.value('google_cloud_service_account_json', 'CHAT_GOOGLE_SERVICE_ACCOUNT_JSON', ctx.getSetting('tts_google_service_account') || ''),
        awsAccessKeyId:        owner.value('amazon_polly_access_key_id', 'CHAT_POLLY_ACCESS_KEY_ID', ctx.getSetting('tts_aws_access_key_id') || ''),
        awsSecretAccessKey:    owner.value('amazon_polly_secret_access_key', 'CHAT_POLLY_SECRET_ACCESS_KEY', ctx.getSetting('tts_aws_secret_access_key') || ''),
        awsRegion:             owner.value('amazon_polly_region', 'CHAT_POLLY_REGION', ctx.getSetting('tts_aws_region') || 'us-east-1'),
        // A whole message is read: 1000 characters, the most a channel's setting takes, is longer than a chat message by
        // default (500).
        maxLength:             ctx.getSetting('tts_max_length') || DEFAULT_TTS_MAX_LENGTH,
        maxQueuePerUser:       ctx.getSetting('tts_max_queue_per_user') || 3,
        maxQueueGlobal:        ctx.getSetting('tts_max_queue_global') || 20,
        defaultVoice:          ctx.getSetting('tts_default_voice') || 'gary',
        // When true (default), chatters without an equipped voice cosmetic get a
        // stable per-username espeak voice so the streamer can tell who is who.
        perUserVoices:         ctx.getSetting('tts_per_user_voices') !== false,
    };
    _settingsCacheTime = now;
    return _settingsCache;
}

// ── Per-user deterministic voice derivation ───────────────────
// Subtle base espeak voices that stay natural/intelligible (no croak/whisper).
const PER_USER_BASE_VOICES = [
    'en', 'en+m1', 'en+m2', 'en+m3', 'en+m4', 'en+m5', 'en+m6', 'en+m7',
    'en+f1', 'en+f2', 'en+f3', 'en+f4', 'en+f5',
];

/**
 * Derive a stable, subtly-randomized espeak voice from an identity key
 * (username / anon id / relay handle). Same key → same voice everywhere on the
 * site, so viewers are recognizable by voice. Params stay in intelligible bands.
 * @param {string} identityKey
 * @returns {{ voice: string, pitch: number, speed: number, gap: number }}
 */
// Espeak-safe bounds for admin-tunable voice params; rate and semitones shape any voice after it speaks (12-02).
const VOICE_BOUNDS = { pitch: [0, 99], speed: [80, 450], gap: [0, 20], rate: [0.5, 2], semitones: [-12, 12] };
function _clampVoiceParams(p) {
    p = p || {};
    const voices = new Set(PER_USER_BASE_VOICES);
    const voice = (typeof p.voice === 'string' && /^[a-z0-9+._-]{1,24}$/i.test(p.voice)) ? p.voice : 'en';
    const clamp = (v, [lo, hi], d) => { v = Math.round(Number(v)); return Number.isFinite(v) ? Math.max(lo, Math.min(hi, v)) : d; };
    const clampF = (v, [lo, hi], d, step) => { v = Number(v); return Number.isFinite(v) ? Math.round(Math.max(lo, Math.min(hi, v)) / step) * step : d; };
    // A catalog voice (VOICE_CATALOG: Google, Polly, the character voices) instead of a plain espeak voice.
    const voiceId = typeof p.voice_id === 'string' && Object.prototype.hasOwnProperty.call(VOICE_CATALOG, p.voice_id) ? p.voice_id : null;
    return {
        voice: voice, // allow any valid-looking espeak voice string (incl. catalog voices like en+f3)
        pitch: clamp(p.pitch, VOICE_BOUNDS.pitch, 50),
        speed: clamp(p.speed, VOICE_BOUNDS.speed, 165),
        gap: clamp(p.gap, VOICE_BOUNDS.gap, 0),
        voice_id: voiceId,
        rate: Math.round(clampF(p.rate, VOICE_BOUNDS.rate, 1, 0.05) * 100) / 100,
        semitones: clampF(p.semitones, VOICE_BOUNDS.semitones, 0, 1),
        _voiceInList: voices.has(voice),
    };
}

/**
 * Tempo and pitch on any clip (12-02, Maticus "was trying to change his voice and slow it down"): ffmpeg's rubberband,
 * or atempo and asetrate where it has no rubberband. A clip with rate 1 and 0 semitones is returned as it is.
 */
let _rubberband = null;
function _hasRubberband() {
    if (_rubberband !== null) return _rubberband;
    try { _rubberband = /\brubberband\b/.test(require('child_process').execFileSync('ffmpeg', ['-hide_banner', '-filters'], { encoding: 'utf8', timeout: 5000 })); } catch { _rubberband = false; }
    return _rubberband;
}
function adjustAudio(result, { rate = 1, semitones = 0 } = {}) {
    if (!result || !result.audio || (Math.abs(rate - 1) < 0.01 && Math.abs(semitones) < 0.01)) return Promise.resolve(result);
    const factor = Math.pow(2, semitones / 12);
    const filter = _hasRubberband()
        ? `rubberband=tempo=${rate.toFixed(3)}:pitch=${factor.toFixed(4)}`
        : `asetrate=48000*${factor.toFixed(4)},aresample=48000,atempo=${Math.max(0.5, Math.min(2, rate / factor)).toFixed(3)}`;
    return new Promise((resolve) => {
        const ff = require('child_process').spawn('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-i', 'pipe:0', '-af', filter, '-f', 'mp3', '-b:a', '96k', 'pipe:1']);
        const out = [];
        const timer = setTimeout(() => { try { ff.kill('SIGKILL'); } catch { /* gone */ } }, 20000);
        ff.stdout.on('data', (c) => out.push(c));
        ff.on('error', () => { clearTimeout(timer); resolve(result); });
        ff.on('close', (code) => {
            clearTimeout(timer);
            const buf = Buffer.concat(out);
            if (code !== 0 || !buf.length) return resolve(result);   // the clip as made, never silence
            resolve({ ...result, audio: buf.toString('base64'), mimeType: 'audio/mpeg' });
        });
        ff.stdin.on('error', () => { /* ffmpeg gave up early */ });
        ff.stdin.end(Buffer.from(result.audio, 'base64'));
    });
}

/** The admin-set voice for an identity, clamped, or null. */
async function overrideFor(identityKey) {
    const key = String(identityKey || '').trim().toLowerCase();
    if (!key) return null;
    try { const ov = await db.getTtsVoiceOverride(key); return ov && (ov.voice || ov.voice_id) ? _clampVoiceParams(ov) : null; } catch { return null; }
}
/**
 * Speak with an admin-set voice: a catalog voice (as equipped) or an espeak voice with its pitch and speed, then the
 * rate and semitones on top. It wins over an equipped voice and the per-user voice (chat-server _makeTtsAudio).
 */
async function synthesizeWithOverride(text, ov, username, maxLengthOverride, personId = null) {
    const settings = getTTSSettings();
    if (!settings.enabled) return null;
    const p = _clampVoiceParams(ov);
    let result;
    if (p.voice_id) result = await synthesize(text, p.voice_id, username, maxLengthOverride, personId);
    else {
        const effMax = Math.min(1200, Math.max(1, Number(maxLengthOverride) || settings.maxLength));
        const cleanText = sanitize(text, effMax, username);
        if (!cleanText) return null;
        result = await _synthesizeWithDef(cleanText, { engine: 'espeak-ng', params: p, name: `Voice-${p.voice}` }, `override:${p.voice}`);
    }
    return await adjustAudio(result, p);
}
/** Every catalog voice the editor offers: id, name, mark, engine and rarity (no credentials, no provider ids). */
function voiceCatalogList() {
    return Object.entries(VOICE_CATALOG).map(([id, v]) => ({ id, name: v.name, emoji: v.emoji || '', engine: v.engine, rarity: v.rarity || null }));
}
// The pure hash-derived (auto-assigned) voice — no override lookup.
function autoUserVoiceParams(identityKey) {
    const key = String(identityKey || 'anon').trim().toLowerCase() || 'anon';
    const h = crypto.createHash('sha256').update(key).digest();
    // Distinct byte slices → weakly independent axes.
    const voice = PER_USER_BASE_VOICES[h[0] % PER_USER_BASE_VOICES.length];
    const pitch = 30 + (h[1] % 46);   // 30..75  (default 50)
    const speed = 150 + (h[2] % 41);  // 150..190 wpm (natural range)
    const gap = h[3] % 4;             // 0..3    (subtle cadence variation)
    return { voice, pitch, speed, gap };
}
async function deriveUserVoiceParams(identityKey) {
    const key = String(identityKey || 'anon').trim().toLowerCase() || 'anon';
    // An admin-set override wins over the auto-assigned voice.
    try { const ov = await db.getTtsVoiceOverride(key); if (ov && ov.voice) return _clampVoiceParams(ov); } catch { /* fall through to auto */ }
    return autoUserVoiceParams(key);
}

/**
 * Synthesize a chat line using a per-user derived espeak voice.
 * @returns Promise resolving to the same shape as synthesize(), or null.
 */
async function synthesizeUserVoice(text, identityKey, username, maxLengthOverride) {
    const settings = getTTSSettings();
    if (!settings.enabled) return null;
    // A channel may raise its TTS length above the site default (hard-capped at 1200).
    const effMax = Math.min(1200, Math.max(1, Number(maxLengthOverride) || settings.maxLength));
    const cleanText = sanitize(text, effMax, username);
    if (!cleanText) return null;
    const params = await deriveUserVoiceParams(identityKey);
    const voiceDef = { engine: 'espeak-ng', params, name: `Voice-${params.voice}` };
    // Use a synthetic voiceId so the client can distinguish auto voices if needed.
    return await _synthesizeWithDef(cleanText, voiceDef, `auto:${params.voice}`);
}

/** Invalidate settings cache (call after admin updates) */
function invalidateSettingsCache() {
    _settingsCache = null;
    _settingsCacheTime = 0;
}

// ── espeak-ng Detection ───────────────────────────────────────
let _espeakBinary = null;
let _espeakDetected = false;

function detectEspeak() {
    if (_espeakDetected) return _espeakBinary;
    _espeakDetected = true;
    for (const bin of ['espeak-ng', 'espeak']) {
        try {
            execFileSync(bin, ['--version'], { timeout: 3000, encoding: 'utf8' });
            _espeakBinary = bin;
            console.log(`[TTS] Detected ${bin}`);
            return bin;
        } catch { /* try next */ }
    }
    console.warn('[TTS] espeak-ng not found — espeak voices will be unavailable');
    return null;
}

// ── Google Cloud TTS ──────────────────────────────────────────
let _googleAccessToken = null;
let _googleTokenExpiry = 0;

function _getGoogleServiceAccount(settings) {
    const raw = settings.googleServiceAccount;
    if (!raw) return null;
    try {
        return JSON.parse(raw);
    } catch {
        // Try as file path
        try { return JSON.parse(fs.readFileSync(raw, 'utf8')); } catch { return null; }
    }
}

function _getGoogleAccessToken(sa) {
    return new Promise((resolve, reject) => {
        const now = Math.floor(Date.now() / 1000);
        if (_googleAccessToken && now < _googleTokenExpiry - 300) {
            return resolve(_googleAccessToken);
        }
        // Build JWT
        const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url');
        const claim = Buffer.from(JSON.stringify({
            iss: sa.client_email,
            scope: 'https://www.googleapis.com/auth/cloud-platform',
            aud: 'https://oauth2.googleapis.com/token',
            iat: now,
            exp: now + 3600,
        })).toString('base64url');
        const sig = crypto.createSign('RSA-SHA256').update(`${header}.${claim}`).sign(sa.private_key, 'base64url');
        const jwt = `${header}.${claim}.${sig}`;

        const body = `grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Ajwt-bearer&assertion=${jwt}`;
        const req = https.request('https://oauth2.googleapis.com/token', {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'Content-Length': Buffer.byteLength(body) },
        }, (res) => {
            let data = '';
            res.on('data', c => data += c);
            res.on('end', () => {
                try {
                    const parsed = JSON.parse(data);
                    _googleAccessToken = parsed.access_token;
                    _googleTokenExpiry = now + (parsed.expires_in || 3600);
                    resolve(_googleAccessToken);
                } catch (e) { reject(new Error('Google token parse error')); }
            });
        });
        req.on('error', reject);
        req.end(body);
    });
}

function synthesizeGoogleCloud(text, voiceDef, override) {
    return new Promise(async (resolve, reject) => {
        const settings = override || getTTSSettings();
        const sa = _getGoogleServiceAccount(settings);
        const apiKey = settings.googleApiKey;
        if (!sa && !apiKey) return reject(new Error('Google Cloud TTS not configured'));
        // Every direct Google call (a Google voice, a Polly voice's Google stand-in, an admin test) reserves its
        // characters first; past the month's cap it is refused and the caller speaks with the free local voice.
        const cap = settings.googleMonthlyChars != null ? settings.googleMonthlyChars : 1000000;
        if (!(await require('./tts-meter').take('google-cloud', String(text || '').length, cap))) {
            return reject(new Error('the monthly Google voice allowance is used up'));
        }

        const cv = voiceDef.cloudVoice;
        const requestBody = JSON.stringify({
            input: { text },
            voice: { languageCode: cv.locale, name: cv.name, ssmlGender: cv.gender },
            audioConfig: { audioEncoding: 'MP3', speakingRate: cv.speakingRate != null ? cv.speakingRate : 1.0, pitch: cv.pitch != null ? cv.pitch : 0.0 },
        });

        let headers = { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(requestBody) };
        let url = 'https://texttospeech.googleapis.com/v1/text:synthesize';

        if (sa) {
            try {
                const token = await _getGoogleAccessToken(sa);
                headers['Authorization'] = `Bearer ${token}`;
            } catch (e) { return reject(e); }
        } else {
            url += `?key=${apiKey}`;
        }

        const req = https.request(url, { method: 'POST', headers }, (res) => {
            let data = '';
            res.on('data', c => data += c);
            res.on('end', () => {
                try {
                    const parsed = JSON.parse(data);
                    if (parsed.audioContent) {
                        resolve({ audio: parsed.audioContent, mimeType: 'audio/mpeg', engine: 'google-cloud', voiceName: cv.name });
                    } else {
                        reject(new Error(parsed.error?.message || 'Google TTS returned no audio'));
                    }
                } catch (e) { reject(e); }
            });
        });
        req.on('error', reject);
        req.end(requestBody);
    });
}

// ── Amazon Polly ──────────────────────────────────────────────
function _awsSign({ method, service, region, path: urlPath, body, headers: extraHeaders, settings: creds }) {
    const settings = creds || getTTSSettings();
    const accessKey = settings.awsAccessKeyId;
    const secretKey = settings.awsSecretAccessKey;
    if (!accessKey || !secretKey) throw new Error('AWS credentials not configured');

    const now = new Date();
    const dateStamp = now.toISOString().replace(/[:-]|\.\d{3}/g, '').slice(0, 8);
    const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
    const host = `${service}.${region}.amazonaws.com`;

    const headers = {
        'Host': host,
        'X-Amz-Date': amzDate,
        'Content-Type': 'application/json',
        ...extraHeaders,
    };

    const signedHeaderKeys = Object.keys(headers).map(k => k.toLowerCase()).sort().join(';');
    const canonicalHeaders = Object.keys(headers).map(k => `${k.toLowerCase()}:${headers[k].trim()}`).sort().join('\n') + '\n';
    const payloadHash = crypto.createHash('sha256').update(body || '').digest('hex');

    const canonicalRequest = [method, urlPath, '', canonicalHeaders, signedHeaderKeys, payloadHash].join('\n');
    const credentialScope = `${dateStamp}/${region}/${service}/aws4_request`;
    const stringToSign = ['AWS4-HMAC-SHA256', amzDate, credentialScope,
        crypto.createHash('sha256').update(canonicalRequest).digest('hex')].join('\n');

    const hmac = (key, data) => crypto.createHmac('sha256', key).update(data).digest();
    const signingKey = hmac(hmac(hmac(hmac(`AWS4${secretKey}`, dateStamp), region), service), 'aws4_request');
    const signature = crypto.createHmac('sha256', signingKey).update(stringToSign).digest('hex');

    headers['Authorization'] = `AWS4-HMAC-SHA256 Credential=${accessKey}/${credentialScope}, SignedHeaders=${signedHeaderKeys}, Signature=${signature}`;
    return { host, headers };
}

function synthesizePolly(text, voiceDef, override) {
    return new Promise((resolve, reject) => {
        const settings = override || getTTSSettings();
        const pv = voiceDef.pollyVoice;

        let bodyObj = {
            OutputFormat: 'mp3',
            Text: text,
            TextType: 'text',
            VoiceId: pv.voiceId,
            Engine: pv.engine,
        };
        if (pv.locale) bodyObj.LanguageCode = pv.locale;
        const body = JSON.stringify(bodyObj);

        let signed;
        try {
            signed = _awsSign({
                method: 'POST', service: 'polly', region: settings.awsRegion,
                path: '/v1/speech', body, settings,
            });
        } catch (e) { return reject(e); }

        const req = https.request({
            hostname: signed.host,
            path: '/v1/speech',
            method: 'POST',
            headers: { ...signed.headers, 'Content-Length': Buffer.byteLength(body) },
        }, (res) => {
            const chunks = [];
            res.on('data', c => chunks.push(c));
            res.on('end', () => {
                const buf = Buffer.concat(chunks);
                if (res.statusCode === 200) {
                    resolve({ audio: buf.toString('base64'), mimeType: 'audio/mpeg', engine: 'amazon-polly', voiceName: pv.voiceId });
                } else {
                    reject(new Error(`Polly HTTP ${res.statusCode}: ${buf.toString('utf8').slice(0, 200)}`));
                }
            });
        });
        req.on('error', reject);
        req.end(body);
    });
}

// ── espeak-ng WAV synthesis ───────────────────────────────────
function synthesizeEspeak(text, voiceDef) {
    return new Promise((resolve, reject) => {
        const bin = detectEspeak();
        if (!bin) return reject(new Error('espeak-ng not installed'));

        const p = voiceDef.params || {};
        const tmpFile = path.join(os.tmpdir(), `openvibe-tts-${Date.now()}-${Math.random().toString(36).slice(2)}.wav`);
        const args = ['-v', p.voice || 'en', '-w', tmpFile];
        if (p.pitch != null) args.push('-p', String(p.pitch));
        if (p.speed != null) args.push('-s', String(p.speed));
        if (p.gap != null) args.push('-g', String(p.gap));
        // Feed the text over stdin, NOT as an argument: espeak-ng's command-line text buffer is
        // 1000 bytes, so anything longer was silently cut at exactly character 1000 no matter
        // what the channel's TTS limit said. stdin has no such cap.
        args.push('--stdin');

        const child = execFile(bin, args, { timeout: 30000 }, (err) => {
            if (err) {
                try { fs.unlinkSync(tmpFile); } catch {}
                return reject(err);
            }
            // Ship MP3, not raw WAV: a 1200-character line is ~3 MB of WAV (4 MB as base64 in
            // the chat socket frame) delivered to EVERY viewer; the same audio is ~200 KB as MP3.
            // Falls back to the WAV if ffmpeg is missing or fails.
            const mp3File = tmpFile.replace(/\.wav$/, '.mp3');
            execFile('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-i', tmpFile, '-ac', '1', '-ar', '22050', '-codec:a', 'libmp3lame', '-b:a', '48k', mp3File], { timeout: 30000 }, (ffErr) => {
                try {
                    let audio, mimeType;
                    if (!ffErr && fs.existsSync(mp3File) && fs.statSync(mp3File).size > 200) { audio = fs.readFileSync(mp3File); mimeType = 'audio/mpeg'; }
                    else { audio = fs.readFileSync(tmpFile); mimeType = 'audio/wav'; }
                    try { fs.unlinkSync(tmpFile); } catch {}
                    try { fs.unlinkSync(mp3File); } catch {}
                    resolve({ audio: audio.toString('base64'), mimeType, engine: 'espeak-ng', voiceName: p.voice });
                } catch (e) { reject(e); }
            });
        });
        try { child.stdin.on('error', () => {}); child.stdin.end(String(text) + '\n'); } catch (e) { reject(e); }
    });
}

// ── Sanitize text ─────────────────────────────────────────────
/**
 * Replace URLs with TTS-friendly descriptions.
 * "check youtube.com/watch?v=abc" → "check (link to youtube)"
 */
// Common gTLDs; every 2-letter TLD is accepted as a country code. Mirrors chat-shared.js.
const _TTS_TLDS = new Set('com net org io co gg tv me app dev xyz info biz live tech online site store blog news wiki gov edu mil int tools quest link click stream fm to ly gl sh cc ws pro club shop art design games game media cloud email fun life world today space website host page video chat social band lol wtf money'.split(/\s+/));
// The endings that are not Latin letters; any other Unicode word after a dot is a word ("да.нет/может").
const _TTS_UNICODE_TLDS = new Set(('рф рус укр бел мкд срб бг қаз мон онлайн сайт орг ком москва дети католик 中国 中國 公司 网络 網路 网址 网站 香港 台灣 台湾 澳門 新加坡 在线 中文网 商城 ' +
    '我爱你 集团 公益 政务 游戏 手机 한국 닷컴 닷넷 みんな コム भारत संगठन नेट कॉम ভারত বাংলা இந்தியா இலங்கை சிங்கப்பூர் భారత్ ભારત ਭਾਰਤ ලංකා ไทย คอม ລາວ السعودية امارات ایران ' +
    'مصر موقع شبكة المغرب الجزائر تونس قطر عمان الاردن فلسطين سورية عراق پاکستان بھارت קום ישראל ευ ελ გე հայ').split(' '));
function _realTld(tld) {
    tld = String(tld || '').toLowerCase();
    if (/^[a-z]+$/.test(tld)) return tld.length === 2 || _TTS_TLDS.has(tld);
    return /^xn--[a-z0-9-]+$/.test(tld) || _TTS_UNICODE_TLDS.has(tld);
}
// Shorten a username for speech: collapse long same-character runs ("WWWW…" → "W") and cap length.
function ttsUsername(name) {
    if (!name) return name;
    let n = String(name).replace(/(.)\1{3,}/g, '$1');
    if (n.length > 18) n = n.slice(0, 18);
    return n;
}
// A host's label is any run without a separator or a sign of the ASCII ones (but - and _); a dot may be one of the wide ones.
const LABEL = '[^\\s\\x00-\\x2c\\x2e\\x2f\\x3a-\\x40\\x5b-\\x5e\\x60\\x7b-\\x7f。．｡]+', DOTS = /[.。．｡]/;
const HOST = new RegExp(`(?:${LABEL}[.。．｡])+${LABEL}`, 'gu'), HOST_HERE = new RegExp(HOST.source, 'uy');
const IP = /^\d{1,3}(?:\.\d{1,3}){3}$/;
const SCHEME = /[a-z][a-z0-9+.-]{0,24}(?::|%(?:25)*3a)(?:[/\\]|%(?:25)*(?:2f|5c)){2}/i;
/** The host that starts at a place in a word: { labels up to a real ending, or null for none; end; more: a port or a path follows }. */
function hostAt(word, at) {
    HOST_HERE.lastIndex = at;
    const m = HOST_HERE.exec(word);
    if (!m) return null;
    const all = m[0].split(DOTS);
    let k = all.length;
    while (k > 1 && !_realTld(all[k - 1])) k--;
    const end = at + m[0].length, more = /^\.?(?::\d+)?[/?#\\]/.test(word.slice(end, end + 12));
    return { labels: k > 1 ? all.slice(0, k) : null, ip: IP.test(m[0]), text: m[0], end, more: more || /^:\d+$/.test(word.slice(end)) };
}
/** What may be said of a host: the plain name before its ending ("example" of www.example.co.uk), else "a site". */
function siteName(host) {
    const h = hostAt(host, 0);
    if (!h || !h.labels || h.labels.length !== h.text.split(DOTS).length || !/^(?::\d*)?[)\]}>"'`*,.;:!?|~_]*$/.test(host.slice(h.end))) return 'a site';
    const l = h.labels[0].toLowerCase() === 'www' && h.labels.length > 2 ? h.labels.slice(1) : h.labels;
    const name = l[l.length - 2 - (l.length > 2 && /^(?:co|com|org|net|ac|gov|edu)$/i.test(l[l.length - 2]))];
    return /^[a-z0-9-]+$/i.test(name) && !/^xn--/i.test(name) ? name : 'a site';
}
/**
 * The link in one word, or null: { at, site }. It runs from `at` to the word's end, whatever that holds, and only `site`
 * is ever said of it. Of what stands before a host's last @ (a name and a password) nothing is said, not even as a site.
 */
function linkIn(word) {
    const start = /^[("'<[{`*_~|“‘«]*/.exec(word)[0].length;
    const from = (at, rest) => {
        const authority = /^[^/?#\\]*/.exec(rest)[0], person = authority.lastIndexOf('@');
        return { at: person >= 0 || word.slice(start, at).includes('@') ? start : at, site: siteName(authority.slice(person + 1)) };
    };
    const scheme = SCHEME.exec(word);
    if (scheme) {
        const rest = word.slice(scheme.index + scheme[0].length);
        if (!scheme[0].includes('%')) return from(scheme.index, rest);
        // Pasted percent-encoded: its separators are escapes too, and a password's can't be told from them.
        if (/@|%(?:25)*40/i.test(rest)) return { at: scheme.index, site: 'a site' };
        return from(scheme.index, rest.replace(/%(?:25)*(?:2f|3f|23|26|5c)/gi, '/').replace(/%(?:25)*3a/gi, ':'));
    }
    const bare = /(?:^|[^\p{L}\p{N}:/\\%])([/\\]{2})(?=[^\s/\\])/u.exec(word);   // //host/path
    if (bare) {
        const at = bare.index + bare[0].length, rest = word.slice(at), person = /^[^/?#\\]*/.exec(rest)[0].lastIndexOf('@');
        const h = hostAt(word, at + person + 1);
        if (h && (h.labels || h.more)) return from(at - 2, rest);
    }
    const www = /(?<![\p{L}\p{M}\p{N}_-])www[.。．｡](?=[^\s.])/iu.exec(word);
    if (www) return from(www.index, word.slice(www.index));
    const isLink = (h) => h && (h.labels ? h.more || /^[\x00-\x7f]*$/.test(h.text) || (/^[\p{L}\p{M}\p{N}.-]+$/u.test(h.text) && /^[a-z]+$/i.test(h.labels[h.labels.length - 1]))
        : h.more && (h.ip || /[?&#][^\s=]+=/.test(word.slice(h.end))));
    const first = hostAt(word, start);
    if (isLink(first) && (first.more || first.end === word.length)) return { at: start, site: siteName(first.text) };
    // name:password@host, or an address to write to.
    for (let i = word.lastIndexOf('@'); i >= start; i = i ? word.lastIndexOf('@', i - 1) : -1) {
        const h = hostAt(word, i + 1);
        if (h && (h.labels || ((h.more || h.ip) && word.slice(start, i).includes(':')))) return { at: start, site: siteName(h.text) };
    }
    for (const m of word.matchAll(HOST)) {
        const h = hostAt(word, m.index);
        if (isLink(h)) return { at: m.index, site: h.labels ? siteName(h.labels.join('.')) : 'a site' };
    }
    if (/\.|%(?:25)*2e/i.test(word) && /%(?:25)*(?:2f|3f|3d|40|5c)/i.test(word)) return { at: start, site: 'a site' };
    return null;
}
/**
 * Whether a word linkIn could not name is still shaped like an address: a host nobody knows (intranet, localhost, a made-up
 * or new ending) with a port, a path or a person before it. It is said as "a site": a word too many called a link costs
 * less than a path or a password read to a room. Ordinary words with these signs stay words: and/or, 24/7, 1.5/day,
 * rating:10/10, @a/@b, /@name, me@home, f@#k.
 */
const TOKEN = /(?=[\w-]*\d)(?=[\w-]*[a-z])[\w-]{16,}/i;
function shapedLikeAddress(word) {
    if (/[/\\]{2}[\p{L}\p{N}[@%][^\s/\\]*[.:/?#@\\%&=][^\s/\\]/u.test(word)) return true;                                // //host/path
    if (/^[^\p{L}\p{N}]*[a-z][a-z0-9+.-]{1,24}:[/\\][^\s/\\]/iu.test(word)) return true;                  // file:/path
    if (/[?&#][^\s=?&#]{1,64}=[^\s=]/.test(word)) return true;                                          // ?key=value
    if (/%(?:25)*(?:2f|5c|3a|3f|40)/i.test(word) && /\p{L}/u.test(word.replace(/%(?:25)*[0-9a-f]{2}/gi, ''))) return true;
    if (/[/\\=&?#%]/.test(word) && TOKEN.test(word)) return true;                                       // a key in a path
    if (/[\p{L}\p{N}][^\s@]*@[^\s@]/u.test(word) && /[:/\\]|\.\p{L}/u.test(word)
        && !/^[^\p{L}\p{N}@]*@?[\p{L}\p{N}_-]+(?:[/&,+|:]+@[\p{L}\p{N}_-]+)+[^\p{L}\p{N}@]*$/u.test(word)) return true;   // name:password@host
    // localhost and [::1] with a port, a path, a query or a fragment (localhost:3000, [::1]#x)
    const local = '(?::\\d{1,5}(?![\\p{L}\\p{N}])|(?::\\d+)?[/\\\\?#].)';
    if (new RegExp(`(?:^|[^\\p{L}\\p{N}])localhost${local}`, 'iu').test(word) || new RegExp(`\\[[0-9a-f:.]*:[0-9a-f:.]*\\]${local}`, 'iu').test(word) || /::[0-9a-f:.]*[/\\?#]\D/i.test(word)) return true;
    const port = /(?:^|[^\p{L}\p{N}])\p{L}[\p{L}\p{N}_-]*:\d{2,5}([/\\?#].*)$/u.exec(word);                 // host:8080/path
    if (port && !/^[/\\]\d+[^\p{L}\p{N}]*$/u.test(port[1])) return true;
    for (const m of word.matchAll(HOST)) {                                         // host.lan:8080, box.local?token, host.lan#frag
        // A dotted host whose ending is a word (as every real ending is: not 3.5:1, Jn.3:16, U.S.?), then a port, a query or a
        // fragment. A Chinese sentence and its question (好的。走吧？什么) stays a sentence.
        const last = m[0].split(DOTS).pop(), rest = word.slice(m.index + m[0].length);
        if (!/^\p{L}[\p{L}\p{N}-]+$/u.test(last) || (/。/.test(m[0]) && !/[a-z0-9%]/i.test(rest))) continue;
        if (/^\.?(?::\d{1,5}(?![\p{L}\p{N}])|(?::\d+)?[?#][\p{L}\p{N}%_~-])/u.test(rest)) return true;
    }
    for (const m of word.matchAll(HOST)) {                                                              // host.anything/path
        const last = m[0].split(DOTS).pop(), after = /^\.?(?::\d+)?([/\\][^\s].*)$/.exec(word.slice(m.index + m[0].length));
        if (!after || [...last].length < 2) continue;                                                   // U.S./UK, a.m./p.m.
        if (/^\d+\p{L}{0,5}$/u.test(last) && /^[/\\][\p{L}\p{N}.,]{1,12}[^\p{L}\p{N}]*$/u.test(after[1])) continue;   // 7.5/10, $3.50/gallon
        if (/。/.test(m[0]) && !/[a-z0-9%]/i.test(after[1])) continue;                                   // a Chinese sentence, then a/b
        return true;
    }
    return false;
}
// The wide and look-alike forms of an address's signs, one for one, so that a place in the word stays the same place.
const WIDE = new Map(Object.entries({ '／': '/', '⁄': '/', '∕': '/', '＼': '\\', '：': ':', '＠': '@', '＃': '#', '？': '?', '＝': '=', '％': '%', '＆': '&' }));

/**
 * Replace links with a spoken description; leave other text (typos like "I.gkt" whose ".gkt" is not a real TLD)
 * untouched so TTS doesn't announce fake links.
 */
function replaceUrlsForTTS(text, username, keep = (words) => words) {
    const uname = ttsUsername(username);
    return String(text == null ? '' : text).replace(/\S+/g, (word) => {
        const plain = word.replace(/[／⁄∕＼：＠＃？＝％＆]/g, (c) => WIDE.get(c));
        if (!/[.。．｡/\\%@?=]/.test(plain) && !/(?:localhost|\])(?::\d|#)/i.test(plain)) return word;
        // The marks around it (`…`, _…_, **…**, ||…||) are no part of the address: the ones before it and the ones after it stay
        // for stripMarkdown to take off as the pair they are, also when the first is on an earlier word ("`GET https://…`"), and
        // with the punctuation after the last one ("*see https://…*, ok"): marks and punctuation only, so nothing of the address.
        const open = /^[`*_~|]*/.exec(plain)[0].length, tail = /(?:[`*_~|]+[)\]}"'”’».,!?;:]*)?$/.exec(plain.slice(open))[0].length;
        const bare = plain.slice(open, plain.length - tail);
        const link = linkIn(bare) || (shapedLikeAddress(bare) ? { at: 0, site: 'a site' } : null);
        const before = link ? bare.slice(0, link.at) : '';
        if (/[^@]@$/.test(before)) link.at = 0;   // who, before a host's @
        else if (before && shapedLikeAddress(before)) Object.assign(link, { at: 0, site: 'a site' });   // two in one word
        return link ? word.slice(0, open + link.at) + keep(uname ? `(${uname} sent a link to ${link.site})` : `(link to ${link.site})`, bare) + word.slice(word.length - tail) : word;
    });
}

/**
 * Symbols people type as words, said as words (Patrick in chat, 12-21: "cant use <", and <3 was read as "3"): <3 and
 * every heart are "heart", </3 and 💔 "broken heart", the usual faces and signs their short name, and a < or > that
 * compares something or stands alone "less than" or "greater than". Three or more of one in a row are said once. An emoji
 * without a name here is left whole to the voice.
 */
const EMOJI_WORDS = new Map(Object.entries({
    'broken heart': '💔', heart: '❤ ♥ 🧡 💛 💚 💙 💜 🤎 🖤 🤍 🩷 🩵 🩶 💖 💗 💓 💞 💕 💘 💝 💟 ❣ 🫶',
    'heart eyes': '😍 😻', 'smiling with hearts': '🥰', kiss: '😘 😗 😙 😚 💋', laughing: '😂 🤣 😆 😹', smile: '😀 😃 😄 😁 😊 🙂 ☺ 😺',
    crying: '😭 😢 😿', wink: '😉', cool: '😎', thinking: '🤔', shrug: '🤷', facepalm: '🤦', angry: '😠 😡 🤬', scared: '😱 😨', sad: '☹ 🙁 😞 😔',
    skull: '💀 ☠', clown: '🤡', ghost: '👻', robot: '🤖', poop: '💩', fire: '🔥', 'one hundred': '💯', eyes: '👀', party: '🎉 🥳 🎊', rocket: '🚀',
    star: '⭐ 🌟', sparkles: '✨', crown: '👑', goat: '🐐', 'thumbs up': '👍', 'thumbs down': '👎', clap: '👏', wave: '👋', pray: '🙏', salute: '🫡',
    flex: '💪', check: '✅ ✔', 'red x': '❌', warning: '⚠',
}).flatMap(([word, list]) => list.split(' ').map((e) => [e, word])));
// One whole emoji: its skin tone, its style and whatever is joined to it. A joined one is named only when the joined part
// changes nothing (a heart on fire, a woman shrugging): an astronaut is no "rocket", a pirate flag no "skull".
const EMOJI_RE = /\p{Extended_Pictographic}[\u{FE0E}\u{FE0F}]?\p{Emoji_Modifier}?(?:\u{200D}\p{Extended_Pictographic}[\u{FE0E}\u{FE0F}]?\p{Emoji_Modifier}?)*/gu;
function emojiWord(emoji) {
    const [first, joined, more] = emoji.split('\u{200D}').map((e) => String.fromCodePoint(e.codePointAt(0)));
    if (more || (joined && !/[\u{2640}\u{2642}]/u.test(joined) && !(first === '❤' && /[\u{1F525}\u{1FA79}]/u.test(joined)))) return '';
    return EMOJI_WORDS.get(first) || '';
}
const SIGNED = '[-+−–±]?[$€£.]?[-−–.]?\\d';   // 5, -5, +5, $5, -$5, $-5, -.5
const NUMBER = new RegExp(`^\\s*(?:${SIGNED}|[-+−–] ?${SIGNED})`);
const LONG_UNIT = 'ms|secs?|seconds?|mins?|minutes?|hours?|hrs?|days?|weeks?|months?|years?|fps|[kmg]?hz|px|cm|mm|ft|[kmgt]b|[kmg]bps|viewers?|followers?|subs|percent|dollars?|bucks|cents?|usd|km|kg|lbs?|miles?|degrees?|points?|pts';
const UNIT = `(?:[%°€$£]|(?:${LONG_UNIT}|[kmbshdg])\\b)`;
// What comes after a <3 that is a number: more digits, a range or a time, or a unit (<3ms, <3h, <3  fps, <3k, <3 s). Anything else is a heart.
const COUNTED = new RegExp(`^(?:[.,:/–-]?\\d|${UNIT}|\\s*(?:%|°|(?:${LONG_UNIT})\\b))`, 'i');
const COUNTED_LETTER = /^\s+[smh](?=$|\s|[.,!?;:)])/;   // small letters only: "<3 M" is a name
// A <3 whose left side is code compares (x<3, if (x <3), while (count <3), if n <3, len(s)<3, i<3; i++): a word in a
// condition's bracket, a one-letter name first or after a condition or a bracket (i and u are people, k is "ok": "(i <3 u)",
// "k <3"), a call or an index, or a ; && || after it. A word and <3 with nothing of code around them stay a heart: ily<3,
// my goat <3, (ty <3), for mom <3, bye x <3.
const CODE_WORD = '(?:if|elif|elsif|while|until|unless|when|return|assert)';
// A call's or a condition's brackets with up to two more levels inside them: len(f(x)), f(g(h(x))).
const BRACKETS = '\\((?:[^()]|\\((?:[^()]|\\([^()]*\\))*\\))*\\)';
const CODE_LEFT = new RegExp(`(?:\\b${CODE_WORD}\\s*\\(\\s*[-+−–!]?[\\p{L}_$][\\p{L}\\p{N}_$]*|(?:^\\s*|\\b${CODE_WORD}\\s+|[(\\[{;]\\s*|&&\\s*|\\|\\|\\s*)(?![iuk])[a-z]|[\\p{L}\\p{N}_$](?:${BRACKETS}|\\[[^[\\]]*\\])+)\\s*$`, 'iu');
// More code on the left: an operand at the end of a condition's open bracket (if (n > 1 && total <3)) or of a condition that has
// compared something already (x > 1 && total <3, x > 1 and y <3), a member (user.age <3, not "ok.ily <3"), or a number that
// starts the text, a bracket or an operand (2 <3, (2 <3), signed, an amount or a share too: -2 <3, $2 <3, 5% <3); "see you at
// 5 <3" is a heart. A return, yield or assert that starts a statement compares whatever it returns (return total <3), unless
// that is a loved one (return u <3) or a word follows (return home <3 u).
const PATH = `[\\p{L}_$][\\p{L}\\p{N}_$]*(?:\\??\\.[\\p{L}_$][\\p{L}\\p{N}_$]*|${BRACKETS}|\\[[^[\\]]*\\])*`;
const AMOUNT = '[-+−–±]?[$€£]?[-−–]?\\d[\\d.,]*[%$€£]?';
const OPERAND = `[-+−–!]?(?:${PATH}|${AMOUNT})`;
const LOVED = '(?:i|u|you|me|ily\\w*|ilu|luv|love|ty\\w*|thx|thanks|bye|gn|gm|gg)';
const CODE_LEFT_TOO = [`\\b${CODE_WORD}\\s*\\((?:[^()]|${BRACKETS})*[\\p{L}\\p{N}_$)\\]%]`, `(?:[<>]=?|[=!]==?)\\s*[^\\s<>]+\\s*(?:&&|\\|\\||\\b(?:and|or)\\b)\\s*!?(?!${LOVED}\\s*$)${PATH}`,
    `(?:^|[^\\p{L}\\p{N}_$.])[\\p{L}_$][\\p{L}\\p{N}_$]*(?:\\??\\.(?!${LOVED}\\s*$)[\\p{L}_$][\\p{L}\\p{N}_$]*)+`, `(?:^|[(\\[{;,=?:+*/-]|&&|\\|\\|)\\s*${AMOUNT}`].map((t) => new RegExp(`${t}\\s*$`, 'iu'));
const RETURNS = new RegExp(`(?:^|[{};:)]|\\b(?:then|else|do)\\b)\\s*(?:return|yield|assert)\\s+(?!${LOVED}\\s*$)${OPERAND}\\s*$`, 'iu');   // and no word after it: return home <3 u
const CODE_RIGHT = /^\s*(?:;|&&|\|\|)/;
// A condition's operand and then what ends a condition (if count <3:, while n <3 {, if x <3 then): Python's colon is no face (<3:)).
const COND_LEFT = new RegExp(`\\b${CODE_WORD}\\s+${OPERAND}\\s*$`, 'iu'), COND_RIGHT = /^\s*(?::(?!\S)|\{|(?:then|do)\b)/;
// In code (`total <3`, a ``` block) a <3 after an operand compares, but a loved one's: it is spaced to "< 3" before the marks
// that say it is code come off. A <3 alone in code (`<3`) stays a heart.
const LOVED_LAST = new RegExp(`(?:^|[^\\p{L}\\p{N}_$])${LOVED}\\s*$`, 'iu');
const comparedInCode = (code) => code.replace(/(?<=[\p{L}\p{N}_$)\]%€$£]\s*)<(?=3)/gu, (m, at, all) => (LOVED_LAST.test(all.slice(0, at)) ? m : '< '));
const OPENS = /(?:^|[\s"'“”‘’`([])$/, CLOSES = /^(?:["'“”‘’`)\]]*[.,!?;:]?(?:\s|$))/;
// What a comparison has on either side of its sign: a word, a number, an amount, an emoji, something in brackets or quotes.
const LEFT = /(?:[\p{L}\p{N})\]%°$€£"'”’\u{E001}\u{FE0F}]|\p{Extended_Pictographic})\s*$/u;
const RIGHT = /^\s*[-+−–±]?(?:[\p{L}\p{N}(["'“‘$€£\u{E001}]|\.\d|\p{Extended_Pictographic})/u;
// A tag, a mention, a comment (<b>, </i>, <a href="x">, <@123>, <t:123:R>), without its last >: "a <b and c> d" is two comparisons.
const TAG = '(?:\\/?[a-z][a-z0-9:-]*(?:\\s+[a-z][\\w:-]*\\s*=\\s*(?:"[^"<>]*"|\'[^\'<>]*\'|[^\\s"\'<>]+))*\\s*\\/?|[@#!:&][^<>]*)';
const TAG_ENDS = new RegExp(`^${TAG}>`, 'i'), TAG_STARTS = new RegExp(`<${TAG}$`, 'i');
const SAID = '\u{E001}';   // around each word said for a sign, so that a run of the same one is found however many words it has
function speakableSymbols(text) {
    let heartEnd = -1;
    const said = (words) => `${SAID}${words}${SAID}`;
    return String(text == null ? '' : text)
        .replace(EMOJI_RE, (m) => { const word = emojiWord(m); return word ? said(word) : m; })
        .replace(/<a?:[A-Za-z0-9_]{1,64}:\d+>|<\/3+(?!\d)|<3+|[<>]=?|[≤≥≦≧⩽⩾]/g, (m, at, all) => {
            if (/^<a?:/.test(m)) return m;   // Discord's emote, whole: speakableEmotes says its name
            const before = all.slice(Math.max(0, at - 120), at);
            let sign = m, after = all.slice(at + m.length);
            if (sign[1] === '/') return said('broken heart');
            if (/^<3/.test(sign)) {
                // After a digit it compares, unless that digit is the last heart's own: <3<3<3.
                const code = heartEnd !== at && (CODE_LEFT.test(before) || CODE_LEFT_TOO.some((re) => re.test(before)) || (/[\p{L}\p{N}_$)\]%]\s*$/u.test(before) && CODE_RIGHT.test(after))
                    || (COND_LEFT.test(before) && COND_RIGHT.test(after)) || (RETURNS.test(before) && !/^\s*\p{L}/u.test(after)));
                if ((heartEnd === at || !/\d$/.test(before)) && !code && !COUNTED.test(after) && !COUNTED_LETTER.test(after)) { heartEnd = at + m.length; return said('heart'); }
                after = sign.slice(1) + after;   // a number after all
                sign = '<';
            }
            const number = sign === '<' && m.length > 1 ? m.slice(1) : '';
            const one = /[≤≥≦≧⩽⩾]/.test(sign);   // one character that means only this
            const equal = one || sign[1] === '=', less = /[<≤≦⩽]/.test(sign);
            // <- and <= are arrows unless a number follows; ≤ and ≥ never are, and after <= a sign and its operand compare (x<=-y).
            const arrow = one ? false : less ? (equal ? /^(?:[=~>]|-(?![\p{L}\p{N}$€£.(]))/u.test(after) : /^[-=~](?![$€£.]?[-−–.]?\d)/.test(after))
                : /[-=~]$/.test(before);
            const tag = less ? TAG_ENDS.test(after) : TAG_STARTS.test(before);
            // >w< and >.< are faces, and the > right after a heart (<3>) closes nothing.
            const face = less ? /(?:^|\s)>[^\s<>]{1,3}$/.test(before) && /^(?:\s|$)/.test(after) : (OPENS.test(before) && /^[^\s<>]{1,3}<(?:\s|$)/.test(after)) || heartEnd === at;
            const counted = /\d\s*$/.test(before) && heartEnd !== at && /^(?:\s|$|[\w$])/.test(after);
            const alone = OPENS.test(before) && (CLOSES.test(after) || /^\s/.test(after));
            const between = (LEFT.test(before) || equal) && RIGHT.test(after);   // a<b, a <b, a< b, x <=-y, >=b
            if (arrow || tag || face || !(one || NUMBER.test(after) || counted || alone || between)) return m;   // sanitize drops the bare sign
            return `${said(`${less ? 'less' : 'greater'} than${equal ? ' or equal to' : ''}`)}${number}`;
        })
        .replace(new RegExp(`(${SAID}[^${SAID}]+${SAID})(?:\\s*\\1){2,}`, 'gu'), '$1')
        .replace(new RegExp(SAID, 'gu'), ' ');
}

/**
 * Emotes are read by their name only (the owner, 2026-11-06): Kick's [emote:123456:Name] and [emoji:Name], Discord's
 * <:name:123> and <a:name:123>, and :shortcode: all become "Name" (underscores read as spaces), and the same word said
 * three or more times in a row (emote spam) is read once. Runs before the <> strip, which would otherwise leave
 * Discord's ":name:123" to be read out.
 * Relayed lines too (12-22): YouTube's shortcodes come back to back (:a::b:) and before punctuation (:kek:!), and their
 * names have hyphens (:face-blue-smiling: is "face blue smiling"); a Kick tag without a name ([emote:123456]) is said
 * as nothing, never as its number. A multi-word name said three or more times in a row is read once, like a word.
 * A name is one thing (12-22, review): :ha-ha-ha: is "ha ha ha" and :ha-ha::ha-ha: is both names, never a run of the word
 * "ha" said once. Runs of the same whole emote and runs of the same word in the prose are each found on their own.
 */
const EMOTE = '\u{E002}';   // around each emote's name, so that the name stays one thing however many words it has
const SHORTCODE = '[A-Za-z0-9_+-]{2,32}';
// A shortcode is not part of a word on either side; a word's letters, marks (é written e + U+0301, Devanagari's vowel
// signs), digits, connectors and joiners are all its own (12-22, review): "café:kek:" written with a combining accent stays.
const WORD_PART = '\\p{L}\\p{M}\\p{N}\\p{Pc}\\u200C\\u200D';
const SHORTCODES = new RegExp(`(?<![${WORD_PART}:])((?::${SHORTCODE}:)+)(?![${WORD_PART}:])`, 'gu');
// An emote's markup as it is written, wherever it is: sanitize keeps it out of the Markdown pass, whose __bold__, _italic_
// and ___ rule would otherwise eat the separators of a name (:ha___ha: read "haha", :___: read as ":_:"). Whether a
// :shortcode: is one is decided after, by SHORTCODES, on the same text as before.
const EMOTE_MARKUP = new RegExp(`\\[(?:emote|emoji):(?:\\d+:)?[A-Za-z0-9_-]{0,64}\\]|<a?:[A-Za-z0-9_]{1,64}:\\d+>|:${SHORTCODE}:`, 'g');
const KEPT = '\u{E003}';   // around the index of a piece of emote markup held out of the Markdown pass
const KEPT_RE = new RegExp(`${KEPT}(\\d+)${KEPT}`, 'gu');
const EMOTE_OR_WORD = new RegExp(`${EMOTE}([^${EMOTE}]*)${EMOTE}|[^\\s${EMOTE}]+`, 'gu');
function speakableEmotes(text) {
    const name = (n) => ` ${EMOTE}${String(n).replace(/[_-]+/g, ' ').trim()}${EMOTE} `;
    const t = String(text == null ? '' : text).replace(new RegExp(EMOTE, 'gu'), '')
        .replace(/\[(?:emote|emoji):(?:\d+:)?([A-Za-z0-9_-]{0,64})\]/g, (_m, n) => (/[A-Za-z]/.test(n) ? name(n) : ' '))
        .replace(/<a?:([A-Za-z0-9_]{1,64}):\d+>/g, (_m, n) => name(n))
        .replace(SHORTCODES, (run) => run.slice(1, -1).split('::').map(name).join(''));
    // Each emote is one token (its whole name), each other word one token; a name with nothing left (:__:) is said as nothing.
    const tokens = [];
    for (const m of t.matchAll(EMOTE_OR_WORD)) {
        const said = m[1] === undefined ? m[0] : m[1].trim().replace(/\s+/g, ' ');
        if (said) tokens.push({ emote: m[1] !== undefined, said, key: said.toLowerCase() });
    }
    // Runs of the same token, an emote with the same emote or a word with the same word: one or two stay as they are
    // ("no no"); three or more are read once.
    const same = (a, b) => a.emote === b.emote && a.key === b.key;
    const out = [];
    for (let i = 0; i < tokens.length;) {
        let j = i;
        while (j + 1 < tokens.length && same(tokens[j + 1], tokens[i])) j++;
        const run = j - i + 1;
        out.push(tokens[i].said);
        if (run === 2) out.push(tokens[i + 1].said);
        i = j + 1;
    }
    return out.join(' ');
}

/**
 * Markdown read as words, not symbols (12-02, the owner: TTS "reads out the asterisks … it should … filter those from
 * tts so it doesnt read out a bunch of dumbass asterisks. same with other markdown like italic"): **bold**, *italic*,
 * __bold__, _italic_, ~~struck~~, `code`, a heading's # and a quote's > lose their marks and keep their words. A lone
 * asterisk or underscore inside a word (snake_case, 5*3) stays.
 */
function stripMarkdown(text) {
    // Nested marks (*a *b* c*) come off from the inside out: a pass more while anything changed.
    let s = String(text || '');
    for (let i = 0; i < 3; i++) { const next = stripMarkdownOnce(s); if (next === s) break; s = next; }
    return s;
}
// A line's > is a quote unless it compares: a number touching it, or after spaces a signed number (> -3 dB) or a number and a unit.
const QUOTE_RE = new RegExp(`^[ \\t]{0,3}>(?!${SIGNED}|=|[ \\t]*$|[ \\t]*[-+−–±][$€£]?\\.?\\d|[ \\t]*${SIGNED}[\\d.,]*[ \\t]*(?:${UNIT}|$))[ \\t]?`, 'gim');
function stripMarkdownOnce(text) {
    return String(text || '')
        .replace(/```([\s\S]*?)```/g, '$1')
        .replace(/`([^`\n]+)`/g, '$1')
        .replace(/(\*\*|__)(?=\S)([\s\S]*?\S)\1/g, '$2')
        .replace(/(^|[^\w*])\*(?=\S)([^*\n]*?\S)\*(?!\w)/g, '$1$2')
        .replace(/(^|[^\w_])_(?=\S)([^_\n]*?\S)_(?!\w)/g, '$1$2')
        .replace(/~~(?=\S)([\s\S]*?\S)~~/g, '$1')
        .replace(/^\s{0,3}#{1,6}\s+/gm, '')
        .replace(QUOTE_RE, '')
        .replace(/\*{2,}|_{3,}|~{2,}/g, '');
}

function sanitize(text, maxLen, username) {
    // Links first, and out of the way until the end: a heart or an emote in an address must not break it into words that are read out.
    // One address keeps one place, so the same link pasted three times is one run (said once) and different links are all said.
    const links = [], at = new Map();
    const hold = (words, address) => { if (!at.has(address)) at.set(address, links.push(words) - 1); return `\u{E000}${at.get(address)}\u{E000}`; };
    const raw = String(text == null ? '' : text).replace(/[\u{E000}\u{E001}\u{E003}\u{200B}\u{2060}\u{FEFF}\u{AD}]/gu, '').replace(/&lt;|＜/g, '<').replace(/&gt;|＞/g, '>');
    const held = replaceUrlsForTTS(raw, username, hold);
    // An emote's markup is held out of the Markdown pass whole (an emote's name is no Markdown) and put back as written.
    const kept = [];
    const keep = (markup) => `${KEPT}${kept.push(markup) - 1}${KEPT}`;
    const markedDown = stripMarkdown(held.replace(/```[\s\S]*?```|`[^`\n]+`/g, comparedInCode).replace(EMOTE_MARKUP, keep))
        .replace(KEPT_RE, (_m, n) => kept[n]);
    // A mark that touches a link and has no partner is no word either.
    const unmarked = markedDown.replace(/[`*_~|]+(?=\u{E000}\d+\u{E000})|(?<=\u{E000}\d+\u{E000})[`*_~|]+/gu, '');
    let clean = speakableEmotes(speakableSymbols(unmarked)).replace(/[<>]/g, '').replace(/[\x00-\x1f]/g, ' ').trim();
    clean = clean.replace(/\u{E000}(\d+)\u{E000}/gu, (m, n) => links[n]);
    if (maxLen && clean.length > maxLen) clean = cutAtWord(clean, maxLen);
    return clean;
}

/** The first maxLen characters, ending at the last whole word when one ends in the last 40 % (a line cut short is never
 *  read to the middle of a word). */
function cutAtWord(text, maxLen) {
    let cut = text.slice(0, maxLen);
    if (/\S/.test(text[maxLen] || '')) {
        const space = cut.search(/\s\S*$/);
        if (space >= maxLen * 0.6) cut = cut.slice(0, space);
    }
    return cut.trim();
}

// ── Exchange TTS (the shared speech system, on by default when AI is configured) ──
// Cloud voices synthesize through AI's POST /v1/audio/speech instead of the providers directly:
// Chat's voice id travels as the Exchange voice, one to one, so nobody hears a difference, and
// the chatter the line is for travels as on_behalf_of so the shared caps (and the bill) bind to
// the person, not to Chat. No provider host is called on this path (a failure falls back to
// local espeak, never direct). Espeak and browser voices stay local — they cost nothing.
const USER_SUBJECT_RE = /^usr_[0-9A-HJKMNP-TV-Z]{26}$/;
async function synthesizeViaExchange(text, voiceDef, voiceId, personId = null, { sample = false } = {}) {
    // Paid synthesis binds to the chatter: without a verified subject the caller must not spend
    // through Exchange at all (it would bill Chat's service token, unbounded by the monthly meter).
    // The one exception is a voice's sample (./voice-samples.js): Chat's own account, one try a day per voice, kept for good.
    if (!sample && (!personId || !USER_SUBJECT_RE.test(String(personId)))) throw new Error('exchange TTS needs the chatter subject');
    const client = require('../ai/client');
    const token = await client.bearer();
    const { ai } = require('../config');
    const res = await fetch(`${String(ai.internalUrl).replace(/\/+$/, '')}/v1/audio/speech`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', Accept: 'audio/mpeg, audio/ogg, audio/wav' },
        // The voice id travels unchanged: Chat's voice ids map one to one onto Exchange voices.
        body: JSON.stringify({ model: 'tts-1', input: text, voice: voiceId, response_format: 'mp3',
            ...(sample ? { max_cost_usd: 0.05 } : { on_behalf_of: { type: 'user', id: String(personId) } }) }),
        signal: AbortSignal.timeout(60000),
    });
    if (!res.ok) {
        const reply = await res.json().catch(() => null);
        // A spent allowance says when it resets (AI: retry_at, and Retry-After in seconds or as a date).
        const after = res.headers && res.headers.get ? res.headers.get('retry-after') : null;
        const afterAt = after == null ? null : (/^\d+$/.test(String(after).trim()) ? Date.now() + Number(after) * 1000 : Date.parse(after));
        const retryAt = reply?.retry_at || (Number.isFinite(afterAt) ? new Date(afterAt).toISOString() : null);
        throw Object.assign(new Error(`exchange TTS answered ${res.status}`), { code: reply?.error?.code, retryAt, cap: reply?.speech_cap?.cap });
    }
    const buf = Buffer.from(await res.arrayBuffer());
    if (!buf.length) throw new Error('exchange TTS returned no audio');
    return { audio: buf.toString('base64'), mimeType: res.headers.get('content-type') || 'audio/mpeg',
        engine: voiceDef.engine, voiceName: (voiceDef.cloudVoice && voiceDef.cloudVoice.name) || (voiceDef.pollyVoice && voiceDef.pollyVoice.voiceId) || 'exchange' };
}

// ── Main synthesis function ───────────────────────────────────
/**
 * Synthesize TTS audio for a chat message.
 * @param {string} text - The text to speak
 * @param {string} [voiceId] - Voice ID from VOICE_CATALOG (defaults to site setting)
 * @param {string} [username] - Username for link replacement context
 * @returns {Promise<{audio: string, mimeType: string, engine: string, voiceName: string, voiceId: string} | null>}
 *   Returns null if TTS is disabled or voice is browser-only
 */
async function synthesize(text, voiceId, username, maxLengthOverride, personId = null) {
    const settings = getTTSSettings();
    if (!settings.enabled) return null;

    // A channel may raise its TTS length above the site default (hard-capped at 1200).
    const effMax = Math.min(1200, Math.max(1, Number(maxLengthOverride) || settings.maxLength));
    const cleanText = sanitize(text, effMax, username);
    if (!cleanText) return null;

    const vid = voiceId || settings.defaultVoice;
    // A renamed or unknown voice id is never silent: Gary reads it, and the journal says so once per id.
    if (!Object.prototype.hasOwnProperty.call(VOICE_CATALOG, vid)) {
        warnUnknownVoice(vid);
        return await _synthesizeWithDef(cleanText, VOICE_CATALOG.gary, 'gary', personId);
    }
    const voiceDef = VOICE_CATALOG[vid];

    return await _synthesizeWithDef(cleanText, voiceDef, vid, personId);
}

async function _synthesizeWithDef(text, voiceDef, voiceId, personId = null) {
    const settings = getTTSSettings();

    // "Browser" voices were designed for client-side Web Speech synthesis, but this
    // pipeline renders TTS server-side and broadcasts the audio — so a browser voice
    // produced no sound at all. Render them with espeak instead, mapping the Web Speech
    // pitch (0–2, 1=normal) and rate (~0.1–10, 1=normal) onto espeak's pitch/speed.
    if (voiceDef.engine === 'browser') {
        const bv = voiceDef.browserVoice || {};
        const espeakDef = {
            engine: 'espeak-ng',
            name: voiceDef.name,
            params: {
                voice: bv.voice || 'en',
                pitch: Math.max(0, Math.min(99, Math.round((bv.pitch != null ? bv.pitch : 1) * 50))),
                speed: Math.max(80, Math.min(400, Math.round((bv.rate != null ? bv.rate : 1) * 175))),
            },
        };
        try {
            return { ...(await synthesizeEspeak(text, espeakDef)), voiceId };
        } catch (err) {
            console.error(`[TTS] Browser-voice espeak render failed (${voiceId}):`, err.message);
            return null;
        }
    }

    // Behind tts_exchange a cloud voice never touches a provider host: it speaks through Exchange,
    // and an Exchange failure falls back to local espeak, never to the providers directly. Without a
    // verified chatter subject there is no Exchange spend at all: the local fallback speaks instead
    // (batch 7 review). With tts_exchange off, the metered direct providers below keep their path.
    if (settings.exchange && (voiceDef.engine === 'google-cloud' || voiceDef.engine === 'amazon-polly')) {
        if (!personId || !USER_SUBJECT_RE.test(String(personId))) return _espeakFallback(text, voiceId);
        try {
            return { ...(await require('./speech-allowance').allowance().run(personId, () => synthesizeViaExchange(text, voiceDef, voiceId, personId), { engine: /^gm_/.test(voiceId) ? 'gemini' : voiceDef.engine })), voiceId };   // Gemini's voices have a cap of their own
        } catch (err) {
            _warnBounded('exchange', `[TTS] Exchange speech failed (${String(err.message || '').slice(0, 160)}): cloud voices use their local stand-ins`);
            return _espeakFallback(text, voiceId);
        }
    }

    try {
        switch (voiceDef.engine) {
            case 'google-cloud': {
                if (!settings.googleApiKey && !settings.googleServiceAccount) {
                    // Fall back to espeak
                    return _espeakFallback(text, voiceId);
                }
                return { ...(await synthesizeGoogleCloud(text, voiceDef)), voiceId };
            }
            case 'amazon-polly': {
                if (!settings.awsAccessKeyId) return await _pollyStandIn(text, voiceDef, voiceId, 'AWS is not configured');
                try {
                    return { ...(await synthesizePolly(text, voiceDef)), voiceId };
                } catch (err) {
                    return await _pollyStandIn(text, voiceDef, voiceId, err.message);
                }
            }
            case 'espeak-ng':
                return { ...(await synthesizeEspeak(text, voiceDef)), voiceId };
            default:
                return _espeakFallback(text, voiceId);
        }
    } catch (err) {
        _warnBounded(`synthesis:${voiceDef.engine}`, `[TTS] Synthesis error (${voiceDef.engine}/${voiceId}): ${String(err.message || '').slice(0, 160)}`);
        // Try the voice's local stand-in on cloud failure
        if (voiceDef.engine !== 'espeak-ng') {
            try { return _espeakFallback(text, voiceId); } catch {}
        }
        return null;
    }
}

// When Polly cannot answer (no AWS key, or a refused one: 2026-10-22 production answered 403 "The security token included
// in the request is invalid" for every Polly voice), each Polly voice speaks with its own Google stand-in, so the voices
// people equip stay different; without Google too it is the voice's local stand-in. The reason is logged at most once
// in ten minutes, so a broken AWS key shows in the logs without flooding them.
async function _pollyStandIn(text, voiceDef, voiceId, reason) {
    _warnBounded('polly', `[TTS] Amazon Polly unavailable (${String(reason || '').slice(0, 160)}): Polly voices use their Google stand-ins`);
    const settings = getTTSSettings();
    if (voiceDef.googleStandIn && (settings.googleApiKey || settings.googleServiceAccount)) {
        try {
            return { ...(await synthesizeGoogleCloud(text, { cloudVoice: voiceDef.googleStandIn })), voiceId, fallback: 'google' };
        } catch (err) {
            _warnBounded('google', `[TTS] Google Cloud TTS failed (${String(err.message || '').slice(0, 160)}): its voices use their local stand-ins`);
        }
    }
    return _espeakFallback(text, voiceId);
}

// One warning per kind (Polly, Google, Exchange, an unknown voice id) in ten minutes, so a dead key or a broken route
// shows in the journal without flooding it. At most 200 kinds are remembered.
const WARN_EVERY_MS = 10 * 60 * 1000;
const _warnedAt = new Map();
function _warnBounded(kind, message) {
    const now = Date.now();
    if (now - (_warnedAt.get(kind) || 0) <= WARN_EVERY_MS) return false;
    _warnedAt.delete(kind);
    _warnedAt.set(kind, now);
    if (_warnedAt.size > 200) _warnedAt.delete(_warnedAt.keys().next().value);
    console.warn(message);
    return true;
}

/**
 * An equipped voice Chat does not know (not in VOICE_CATALOG: renamed, or Live's COSMETICS or Inventory have an id
 * Chat lacks) speaks as Gary: say so in the journal once per id (up to 500 ids), so the mismatch is found and fixed.
 */
const _unknownWarned = new Set();
function warnUnknownVoice(voiceId) {
    const id = String(voiceId || '').replace(/[^a-z0-9_.:-]/gi, '').slice(0, 64);
    if (!id || Object.prototype.hasOwnProperty.call(VOICE_CATALOG, id) || _unknownWarned.has(id)) return false;
    if (_unknownWarned.size >= 500) return false;
    _unknownWarned.add(id);
    console.warn(`[TTS] Equipped voice ${id} is not in Chat's VOICE_CATALOG: Gary reads it`);
    return true;
}

// When a cloud voice cannot speak (Exchange refuses, no verified chatter to bill, Google fails, Polly and its Google
// stand-in both fail) it still speaks as itself: a local espeak voice of its own, male or female as the voice is, so
// the voices people equip do not all become Gary (2026-10-22, "equipped voices sound the same"). Each voice's slot
// starts at a hash of its id and moves to the next free one, so no two share a sound, none is an espeak catalog voice,
// and adding a voice at the end of the catalog changes no existing one.
const LOCAL_STAND_IN_SHAPE = {
    MALE: ['en+m1', 'en+m2', 'en+m3', 'en+m4', 'en+m5', 'en+m6', 'en+m7'],
    FEMALE: ['en+f1', 'en+f2', 'en+f3', 'en+f4', 'en+f5'],
    pitch: [28, 40, 52, 64, 76],
    speed: [145, 165, 185],
};
const LOCAL_STAND_INS = (() => {
    const out = {};
    const taken = new Set(Object.values(VOICE_CATALOG).filter((v) => v.engine === 'espeak-ng')
        .map((v) => `${v.params.voice}|${v.params.pitch}|${v.params.speed}`));
    for (const [id, v] of Object.entries(VOICE_CATALOG)) {
        if (v.engine !== 'google-cloud' && v.engine !== 'amazon-polly') continue;
        const gender = (v.cloudVoice || v.googleStandIn || {}).gender === 'FEMALE' ? 'FEMALE' : 'MALE';
        const voices = LOCAL_STAND_IN_SHAPE[gender];
        const { pitch, speed } = LOCAL_STAND_IN_SHAPE;
        const slots = voices.length * pitch.length * speed.length;
        let slot = crypto.createHash('sha256').update(`stand-in:${id}`).digest().readUInt32BE(0) % slots;
        for (let tries = 0; tries < slots; tries++, slot = (slot + 1) % slots) {
            const params = {
                voice: voices[slot % voices.length],
                pitch: pitch[Math.floor(slot / voices.length) % pitch.length],
                speed: speed[Math.floor(slot / (voices.length * pitch.length))],
            };
            const key = `${params.voice}|${params.pitch}|${params.speed}`;
            if (taken.has(key)) continue;
            taken.add(key);
            out[id] = Object.freeze({ engine: 'espeak-ng', name: `${v.name} (local)`, params: Object.freeze(params) });
            break;
        }
    }
    return Object.freeze(out);
})();

function _espeakFallback(text, voiceId) {
    const fallbackDef = (voiceId && LOCAL_STAND_INS[voiceId]) || VOICE_CATALOG.gary;
    return synthesizeEspeak(text, fallbackDef).then(result => ({ ...result, voiceId, fallback: true }));
}

// ── Queue System (per-stream) ─────────────────────────────────
// TTS queue is managed per-stream in the chat server.
// This module just provides the max limits.
function getQueueLimits() {
    const settings = getTTSSettings();
    return {
        maxGlobal: settings.maxQueueGlobal,
        maxPerUser: settings.maxQueuePerUser,
        maxLength: settings.maxLength,
    };
}

// ── Available voices for a given configuration ────────────────
// Each says whether it is free for everybody, who speaks it and how it sounds; a voice that is one person's is not listed.
function getAvailableVoices() {
    const settings = getTTSSettings();
    const voices = [];
    for (const [id, v] of Object.entries(VOICE_CATALOG)) {
        if (PERSONAL_VOICES.has(id)) continue;
        let available = true;
        if (v.engine === 'google-cloud' && !settings.googleApiKey && !settings.googleServiceAccount) {
            available = false;
        }
        if (v.engine === 'amazon-polly' && !settings.awsAccessKeyId) {
            available = false;
        }
        if (v.engine === 'espeak-ng' && !detectEspeak()) {
            available = false;
        }
        voices.push({ id, ...v, available, free: isFreeVoice(id), kind: voiceKind(id), sound: voiceSound(v) });
    }
    return voices;
}

/** A voice's sample line (./voice-samples.js): a server voice rendered here, a cloud voice through Exchange on Chat's own account. */
async function speakSample(text, voiceId) {
    const def = Object.prototype.hasOwnProperty.call(VOICE_CATALOG, voiceId) ? VOICE_CATALOG[voiceId] : null;
    if (!def) return null;
    if (isServerVoice(def)) return await _synthesizeWithDef(text, def, voiceId);
    return { ...(await synthesizeViaExchange(text, def, voiceId, null, { sample: true })), voiceId };
}

// Synthesize one short line for the owner-settings test (server/settings.js): explicit credentials, no cache.
async function testSynthesize(provider, creds = {}) {
    if (provider === 'amazon-polly') {
        return await synthesizePolly('OpenVibe voice test', VOICE_CATALOG.pl_joanna_std, creds);
    }
    if (provider === 'google-cloud') {
        return await synthesizeGoogleCloud('OpenVibe voice test', VOICE_CATALOG.gc_smooth_operator, creds);
    }
    throw new Error(`no such voice provider: ${provider}`);
}

// ── Exports ───────────────────────────────────────────────────
// Synthesize an arbitrary espeak param set (admin voice preview).
async function synthesizeWithParams(text, params) {
    // The editor's preview: exactly what a message would sound like with these settings.
    return await synthesizeWithOverride(text, params || {}, null);
}

module.exports = {
    VOICE_CATALOG,
    LOCAL_STAND_INS,
    warnUnknownVoice,
    EARNED_VOICES,
    PERSONAL_VOICES,
    isServerVoice,
    isFreeVoice,
    voiceKind,
    voiceSound,
    speakSample,
    RARITY_COLORS,
    synthesize,
    synthesizeUserVoice,
    synthesizeWithParams,
    synthesizeWithOverride,
    overrideFor,
    adjustAudio,
    voiceCatalogList,
    testSynthesize,
    deriveUserVoiceParams,
    autoUserVoiceParams,
    clampVoiceParams: _clampVoiceParams,
    PER_USER_BASE_VOICES,
    VOICE_BOUNDS,
    sanitize,
    stripMarkdown,
    speakableEmotes,
    speakableSymbols,
    getTTSSettings,
    invalidateSettingsCache,
    getQueueLimits,
    getAvailableVoices,
    detectEspeak,
};
