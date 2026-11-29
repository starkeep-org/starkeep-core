/**
 * Draws one random port-band offset per integration run and hands it to every
 * worker. The harness adds the worker's pool id to the offset, so suites that
 * run at the same time always get different bands.
 */
import type { TestProject } from "vitest/node";

/** The number of 50-port bands between 21000 and Linux's ephemeral range. */
export const PORT_BANDS = 230;

declare module "vitest" {
  export interface ProvidedContext {
    portBandOffset: number;
  }
}

export default function setup(project: TestProject): void {
  project.provide("portBandOffset", Math.floor(Math.random() * PORT_BANDS));
}
