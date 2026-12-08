export interface HLCTimestamp {
  readonly wallTime: number;
  readonly counter: number;
  readonly nodeId: string;
}

export interface HLCClock {
  /** The node every timestamp this clock issues names as its author. */
  readonly nodeId: string;
  now(): HLCTimestamp;
  send(): HLCTimestamp;
  receive(remote: HLCTimestamp): HLCTimestamp;
}
