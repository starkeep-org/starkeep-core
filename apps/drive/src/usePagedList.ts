/**
 * A list that loads its next page while the member scrolls, and keeps what it
 * shows up to date.
 *
 * Every step runs after the one before it: a page appended to a list that a
 * refresh changes at the same moment could lose or repeat a row. A new list,
 * such as after a press on a type button, does not wait. It makes the answers of
 * the older steps void.
 */

import { useCallback, useEffect, useRef, useState } from "react";

export interface ListState<Row, More> {
  rows: Row[];
  /** What the server hands out with a page, unread here: where the list continues. */
  more: More;
}

export interface PagedSource<Row, More> {
  first(): Promise<ListState<Row, More>>;
  /** The list with its next page. The same list at its end, which a step before may have reached. */
  next(list: ListState<Row, More>): Promise<ListState<Row, More>>;
  /** The list as far as it is loaded, brought up to date. */
  refresh(list: ListState<Row, More>): Promise<ListState<Row, More>>;
}

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

export function usePagedList<Row, More>(source: PagedSource<Row, More>) {
  const [list, setList] = useState<ListState<Row, More> | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  /** Why the next page did not load. The rows above it stay. */
  const [moreError, setMoreError] = useState<string | null>(null);

  const current = useRef<ListState<Row, More> | null>(null);
  const generation = useRef(0);
  const last = useRef<Promise<void>>(Promise.resolve());
  const waiting = useRef(new Set<string>());

  /** Run a step after the ones before it. A step that already waits is not added again. */
  const enqueue = useCallback(
    (
      name: string,
      step: (list: ListState<Row, More>) => Promise<ListState<Row, More>>,
      failed: (why: string) => void,
      notLoaded: () => void = () => {},
    ) => {
      if (waiting.current.has(name)) return;
      waiting.current.add(name);
      const mine = generation.current;
      last.current = last.current.then(async () => {
        if (mine !== generation.current) return;
        waiting.current.delete(name);
        const before = current.current;
        if (!before) {
          notLoaded();
          return;
        }
        try {
          const after = await step(before);
          if (mine !== generation.current) return;
          current.current = after;
          setList(after);
          setError(null);
          setMoreError(null);
        } catch (e) {
          if (mine === generation.current) failed(message(e));
        }
      });
    },
    [],
  );

  const load = useCallback(() => {
    const mine = ++generation.current;
    waiting.current.clear();
    current.current = null;
    setLoading(true);
    setError(null);
    setMoreError(null);
    last.current = source
      .first()
      .then((first) => {
        if (mine !== generation.current) return;
        current.current = first;
        setList(first);
      })
      .catch((e: unknown) => {
        if (mine === generation.current) setError(message(e));
      })
      .finally(() => {
        if (mine === generation.current) setLoading(false);
      });
  }, [source]);

  const loadMore = useCallback(
    () => enqueue("more", (l) => source.next(l), setMoreError),
    [enqueue, source],
  );

  /** Bring the list up to date in place. A list that never loaded gets loaded. */
  const refresh = useCallback(
    () => enqueue("refresh", (l) => source.refresh(l), setError, load),
    [enqueue, source, load],
  );

  /** Change the list by another request than the source's own, in the same order of steps. */
  const update = useCallback(
    (step: (l: ListState<Row, More>) => Promise<ListState<Row, More>>) =>
      enqueue("update", step, () => {}),
    [enqueue],
  );

  // Nothing may write into a page that has gone away.
  useEffect(() => () => void generation.current++, []);

  return { list, loading, error, setError, moreError, load, loadMore, refresh, update };
}
