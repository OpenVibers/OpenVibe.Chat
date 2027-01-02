/* A file a chat message carries, drawn as the network's file card (openvibe-shared/ov-files.js, plan "Files everywhere"
 * step E1). One file is a card, several are lines. Chat knows what Media answered when the file was sent (the name,
 * the type, the size), so the card stands with those from the first paint; what is inside comes from Media's preview
 * later and fills the same card. Pictures, videos and sounds are not drawn here: they keep Chat's own player.
 * One file for both sides: CommonJS on the server (server/web/ui.js), window.OCFileCard in the browser (chat.js). */
(function (root) {
    'use strict';
    // The kind of file-view@1 a type or a name stands for, until the reader says what the bytes are.
    var BY_TYPE = [
        [/^application\/pdf$/, 'pdf'],
        [/^text\/(csv|tab-separated-values)$|spreadsheetml|^application\/vnd\.ms-excel$|opendocument\.spreadsheet/, 'table'],
        [/^application\/(json|ld\+json|xml|geo\+json)$|^text\/xml$/, 'tree'],
        [/^text\/markdown$/, 'markdown'],
        [/^application\/(zip|gzip|x-gzip|x-tar|x-7z-compressed|x-zip-compressed)$/, 'archive'],
        [/^text\/(x-diff|x-patch)$/, 'diff'],
        [/^text\/calendar$/, 'calendar'],
        [/^text\/vtt$|^application\/x-subrip$/, 'subtitles'],
        [/^application\/x-ipynb\+json$/, 'notebook'],
        [/^(text\/(javascript|x-python|x-c|x-java|css|html|x-sh|x-shellscript|x-yaml|yaml)|application\/(javascript|x-sh|x-yaml|yaml|toml))$/, 'code'],
        [/^text\//, 'text'],
    ];
    var BY_NAME = [
        [/\.pdf$/, 'pdf'], [/\.(csv|tsv|xlsx|xls|ods)$/, 'table'], [/\.(json|xml|geojson)$/, 'tree'], [/\.(md|markdown)$/, 'markdown'],
        [/\.(zip|gz|tgz|tar|7z)$/, 'archive'], [/\.(diff|patch)$/, 'diff'], [/\.ics$/, 'calendar'], [/\.(srt|vtt)$/, 'subtitles'],
        [/\.ipynb$/, 'notebook'], [/\.log$/, 'log'], [/\.(js|mjs|cjs|ts|py|rb|go|rs|c|h|cpp|java|sh|css|html|yaml|yml|toml|sql)$/, 'code'], [/\.txt$/, 'text'],
    ];
    var PLAYED = { image: 1, video: 1, audio: 1 };
    function pick(list, value) { for (var i = 0; i < list.length; i++) if (list[i][0].test(value)) return list[i][1]; return null; }

    /** The file's kind: its type first, its name when the type says little (octet-stream, plain text). */
    function kindOf(a) {
        var type = String((a && a.media_type) || '').split(';')[0].trim().toLowerCase();
        var name = String((a && a.name) || '').toLowerCase();
        if (type === 'text/plain') return pick(BY_NAME, name) || 'text';
        return (type && type !== 'application/octet-stream' && pick(BY_TYPE, type)) || pick(BY_NAME, name) || 'binary';
    }

    /** True for what Chat draws itself (a picture, a video, a sound): the rest is a file card. */
    function played(a) {
        var type = String((a && a.media_type) || '');
        var kind = (a && a.kind) || (/^video\//.test(type) ? 'video' : /^image\//.test(type) ? 'image' : /^audio\//.test(type) ? 'audio' : 'file');
        return PLAYED[kind] === 1;
    }

    /** What Chat knows of a file (a message's public attachment reference) as file-view@1; the inside is "not known". */
    function model(a) {
        var size = Number(a && a.size);
        return {
            v: 1, kind: kindOf(a), id: null, name: String((a && a.name) || 'file'), mime: String((a && a.media_type) || 'application/octet-stream'),
            bytes: isFinite(size) && size > 0 ? size : null, title: null, facts: [], text: '', cut: null, findings: [], problem: null,
        };
    }

    /** The cards of the files of one message that Chat does not play itself: a card for one, a line each for several.
     *  draw is OVFiles.draw; `url` is the checked address of each file (only https on openvibe.media/a/). */
    function html(list, draw, url) {
        var files = (Array.isArray(list) ? list : []).filter(function (a) { return a && !played(a) && url(a.url); });
        if (!files.length || typeof draw !== 'function') return '';
        var size = files.length > 1 ? 'line' : 'card';
        return files.map(function (a) {
            var next = (Array.isArray(a.next) ? a.next : []).map(function (n) { return { label: n.label, href: n.href, icon: n.icon }; });
            return draw(model(a), { size: size, href: url(a.url), actions: next, anchor: a.id ? 'file-' + a.id : '', headingLevel: 4 });
        }).join('');
    }

    var api = { kindOf: kindOf, played: played, model: model, html: html };
    if (typeof module !== 'undefined' && module.exports) module.exports = api;
    if (root) root.OCFileCard = api;
})(typeof window !== 'undefined' ? window : null);
