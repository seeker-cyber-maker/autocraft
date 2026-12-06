// Which session build commands may run on another node (workspace-move.ts movableWhy): only those whose result is their
// output and exit status, read through the shell's quoting; and which warm versions such a command may move to.
import assert from "node:assert/strict";
import { test } from "node:test";
import { movableWhy, moveWarmUse } from "../src/build/workspace-move.ts";
import type { WarmNode } from "../src/build/warm-status.ts";

test("commands that only read the tree move; anything that may write into it, or reads unclearly, waits", () => {
  const moves = [
    "timeout 590 cargo test -p x 2>&1 | tail -30",
    "cargo test 2>&1; echo exit=$?",
    "cargo check 2>&1|grep -E 'error|warning'",
    'grep -E "a|b" Cargo.toml && cargo check',
    "grep -nE '^(<<<<<<<|>>>>>>>)' src/lib.rs || cargo clippy --workspace -- -D warnings",
    "cargo fmt --check && cargo clippy",
    "cargo fmt --all -- --check",
    "env RUST_LOG=debug timeout -k 10 5m nice -n 5 cargo nextest run",
    "time cargo test >/dev/null 2>&1",
    "cd crates/a && RUST_BACKTRACE=1 cargo test -- --nocapture",
    "cat Cargo.toml; ls crates; cargo check 2>/dev/null; sed -n '1,40p' src/lib.rs | sort | uniq -c",
    "command cargo test",
    "cargo test 2>&1; echo exit=$? ${PIPESTATUS[0]}",
    "RUSTFLAGS='-D warnings' cargo check | sort -k2,2n -t: | uniq -c",
  ];
  for (const c of moves) assert.equal(movableWhy(c), null, c);
  const waits: [string, RegExp][] = [
    ["cargo test > /work/out.log", /redirects/],
    ["cargo test 2>err.txt", /redirects/],
    ["sed -i 's/a/b/' src/lib.rs && cargo test", /sed -i/],
    ["sed 's/a/b/w out' src/lib.rs; cargo test", /sed script/],
    ["cargo fmt && cargo test", /without --check/],
    ["cargo check $(echo --workspace)", /nested command/],
    ['cargo check "$(cat flags)"', /nested command/],
    ["grep 'unbalanced && cargo test", /quoting/],
    ["cargo test & sleep 1", /background/],
    ["INSTA_UPDATE=always cargo test", /INSTA_UPDATE/],
    ["env INSTA_UPDATE=always cargo test", /INSTA_UPDATE/],
    ["timeout --weird 5 cargo test", /timeout/],
    ["cargo test | sort -o out.txt", /sort -o/],
    ["git log -3 && cargo check", /may write into the tree/],
    ["cargo test | tee log.txt", /may write into the tree/],
    ["(cd a && cargo test)", /quoting/],
    ["cargo build", /not a check/],
    ["grep -r foo src", /no cargo/],
    ["cargo test | sort --out=x", /sort --out=x is not understood/],
    ["cargo test | sort --compress-program=sh", /not understood/],
    ["cargo check {--target-dir=src/t,-q}", /expands/],
    ["cargo check $X", /expands/],
    ["X=--target-dir=src/t; cargo check", /X may change/],
    ["cargo test -- {--bless,}", /expands/],
    ["sed -n $p src/lib.rs; cargo test", /expands/],
    ["timeout -s $S 5 cargo test", /expands/],
    ["cargo test | uniq -- in -out", /output file/],
    ["PATH=/tmp/x:$PATH cargo test", /PATH may change/],
    ["RUSTC_WRAPPER=sccache cargo check", /RUSTC_WRAPPER/],
    ["RUSTFLAGS='--emit=asm' cargo check", /RUSTFLAGS/],
    ["cargo check --config 'build.target-dir=\"t\"'", /--config/],
  ];
  for (const [c, why] of waits) assert.match(movableWhy(c) ?? "moves", why, c);
});

test("a warm version from another Cargo.lock still serves a moved command, after one from the tree's own lock", () => {
  const lock = "a".repeat(64);
  const node = (cargoLock: string | null): WarmNode => ({
    node: "node-b", fsUsedPct: 10, commit: "b".repeat(40), stored: 0, bytes: 1e9, image: "toolchain:test", envHash: "env", synced: 0, cargoLock,
  });
  const inputs = { target: "pvc" as const, key: "app", image: "toolchain:test", envHash: "env", checkout: "/home/runner/_work/app/app", memoryLimitBytes: 0, memoryRoomBytes: null, nodeMaxBytes: null };
  assert.equal(moveWarmUse(node(lock), lock, inputs).use?.sameLock, true);
  assert.equal(moveWarmUse(node("c".repeat(64)), lock, inputs).use?.sameLock, false);
  assert.equal(moveWarmUse(node(null), lock, inputs).use?.sameLock, false);
  assert.match(moveWarmUse(node(lock), lock, { ...inputs, envHash: "other" }).why ?? "", /another CI env/);
});
