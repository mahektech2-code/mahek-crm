/* ---------------------------------------------------------------------------
 * A BEEP IS PLAYED, NEVER PREPARED. Rewinding a sound is a question the phone
 * answers later, and "later" is after the screen has redrawn, so a player
 * rewound at the moment of the scan is heard behind the picture. Here each
 * player is rewound as soon as it has FINISHED and waits at its start; a scan
 * only says play, and that one call returns with the sound begun.
 *
 * Pure, so it has tests: `beep.ts` hands in the real players.
 * ------------------------------------------------------------------------- */

export type Player = { play: () => void; pause: () => void; seekTo: (s: number) => Promise<void>; onEnd: (done: () => void) => void };

export function pool(players: Player[]): () => void {
  const all = players.map((p) => ({ p, ready: true, used: 0 }));
  let turn = 0;
  for (const x of all) {
    x.p.onEnd(() => {
      const mine = x.used;
      /* Paused first: a finished player is still "playing", and rewinding it would sound it again. */
      x.p.pause();
      const back = () => { if (x.used === mine) x.ready = true; };
      x.p.seekTo(0).then(back, () => {});
    });
  }
  return () => {
    /* One waiting at its start; failing that, the one that has been sounding longest, taken back to its top. */
    const x = all.find((y) => y.ready) ?? all.reduce((a, b) => (b.used < a.used ? b : a));
    const ready = x.ready;
    x.ready = false;
    x.used = ++turn;
    if (ready) return x.p.play();
    const go = () => x.p.play();
    void x.p.seekTo(0).then(go, go);
  };
}
