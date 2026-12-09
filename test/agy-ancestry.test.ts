import './isolate-home.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { findAgyAncestor, type ProcRow } from '../src/agy/ancestry.js';

const t = (s: string) => `2026-12-09T02:00:${s}.0000000Z`;

test('finds agy above cmd.exe', () => {
  const rows: ProcRow[] = [
    { pid: 1, parentPid: 0, name: 'explorer.exe', creationTime: t('00') },
    { pid: 50, parentPid: 1, name: 'agy.exe', creationTime: t('10') },
    { pid: 60, parentPid: 50, name: 'cmd.exe', creationTime: t('20') },
    { pid: 70, parentPid: 60, name: 'node.exe', creationTime: t('21') },
  ];
  assert.equal(findAgyAncestor(rows, 70), 50);
});

test('the walk skips a reused parent PID', () => {
  const rows: ProcRow[] = [
    { pid: 60, parentPid: 1, name: 'agy.exe', creationTime: t('30') },
    { pid: 70, parentPid: 60, name: 'node.exe', creationTime: t('21') },
  ];
  assert.equal(findAgyAncestor(rows, 70), undefined);
});

const chain = (levels: number): ProcRow[] => {
  const rows: ProcRow[] = [{ pid: 100, parentPid: 101, name: 'node.exe', creationTime: t('50') }];
  for (let i = 1; i <= levels; i++) {
    rows.push({ pid: 100 + i, parentPid: 101 + i, name: i === levels ? 'agy.exe' : 'cmd.exe', creationTime: t(String(50 - i).padStart(2, '0')) });
  }
  return rows;
};

test('the walk stops after six steps', () => {
  assert.equal(findAgyAncestor(chain(7), 100), undefined);
  assert.equal(findAgyAncestor(chain(6), 100), 106);
});

test('names match agy and AGY.EXE, not agy-helper.exe', () => {
  for (const [name, expected] of [['agy', 5], ['AGY.EXE', 5], ['agy-helper.exe', undefined]] as const) {
    const rows: ProcRow[] = [{ pid: 5, parentPid: 0, name }, { pid: 6, parentPid: 5, name: 'node' }];
    assert.equal(findAgyAncestor(rows, 6), expected, name);
  }
});

test('rows without creation times (ps) still walk', () => {
  const rows: ProcRow[] = [
    { pid: 10, parentPid: 1, name: 'agy' },
    { pid: 20, parentPid: 10, name: 'sh' },
    { pid: 30, parentPid: 20, name: 'node' },
  ];
  assert.equal(findAgyAncestor(rows, 30), 10);
});
