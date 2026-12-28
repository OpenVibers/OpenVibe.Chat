'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { parseHTML } = require('linkedom');
const { selector, ROWS, EXPECTED } = require('./helpers/room-delete-row-selector');

function picked(document, row) {
    const form = document.getElementById(row).querySelector(selector());
    return form && [form.id, form.getAttribute('method'), form.getAttribute('action'), form.querySelector('[name="csrf"]')?.getAttribute('value')];
}

test('deleteRow selects the existing room form whose own class is oc-del', () => {
    const { document } = parseHTML(ROWS);
    assert.deepEqual(picked(document, 'room-row'), EXPECTED['room-row']);
});

test('deleteRow retains the wrapped form and never selects a sibling or unrelated form', () => {
    const { document } = parseHTML(ROWS);
    assert.deepEqual(picked(document, 'wrapped-row'), EXPECTED['wrapped-row']);
    assert.equal(picked(document, 'absent-row'), null);
    assert.equal(document.getElementById('room-row').contains(document.getElementById('wrapped-form')), false);
});
