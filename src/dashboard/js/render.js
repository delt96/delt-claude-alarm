import { state } from './state.js';

// Kept in state, like all that changes: every start() registers anew, and resetState() clears what an earlier one left.
const drawings = () => (state.drawings ??= new Map());

export function register(name, draw) {
  drawings().set(name, draw);
}

export function refresh(...names) {
  for (const name of names) drawings().get(name)?.();
}

export function refreshAll() {
  for (const draw of drawings().values()) draw();
}
