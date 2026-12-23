/**
 * Finds bands of ports on which nothing listens and hands them to every
 * worker, once per integration run. The suites start and stop servers by port,
 * so a band never holds a port of a program that already runs.
 */
import { spawnSync } from "node:child_process";
import type { TestProject } from "vitest/node";

export const BAND_SIZE = 50;
/** The bands end below 32768, where Linux starts handing out ephemeral ports. */
const FIRST_PORT = 21_000;
const PORT_BANDS = 230;

declare module "vitest" {
  export interface ProvidedContext {
    /** The first port of each free band, in a random order, so runs in other checkouts rarely share one. */
    freeBands: number[];
  }
}

/** Every port that a program listens on, by the same tool that Stop finds a server with. */
function listeningPorts(): number[] {
  const run = spawnSync("lsof", ["-nP", "-iTCP", "-sTCP:LISTEN", "-Fn"], { encoding: "utf8" });
  // lsof exits 1 when nothing listens. Without lsof no port is known to be free.
  if (run.error) throw run.error;
  return [...run.stdout.matchAll(/^n.*:(\d+)$/gm)].map((match) => Number(match[1]));
}

export default function setup(project: TestProject): void {
  const taken = new Set(
    listeningPorts().map((port) => Math.floor((port - FIRST_PORT) / BAND_SIZE)),
  );
  const offset = Math.floor(Math.random() * PORT_BANDS);
  const bands = Array.from({ length: PORT_BANDS }, (_, i) => (offset + i) % PORT_BANDS);
  project.provide(
    "freeBands",
    bands.filter((band) => !taken.has(band)).map((band) => FIRST_PORT + band * BAND_SIZE),
  );
}
