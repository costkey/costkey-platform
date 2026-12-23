import { useCallback, useEffect, useRef, useState } from "react";
import { listEvalJobs, type EvalJob } from "../datasetsApi";

const JOBS_MS = 1500;
const JOBS_IDLE_MS = 15_000;

export const isActive = (job: EvalJob) => job.state === "queued" || job.state === "running";

/** This dataset's console-started evals: followed closely while one runs. */
export function useEvalJobs(projectId: string, datasetId: string, onFinished: () => void): { jobs: EvalJob[]; refresh: () => void } {
  const [jobs, setJobs] = useState<EvalJob[]>([]);
  const [turn, setTurn] = useState(0);
  const finished = useRef(onFinished);
  useEffect(() => { finished.current = onFinished; }, [onFinished]);
  useEffect(() => {
    let cancelled = false;
    let timer: number | undefined;
    let wasActive = false;
    const load = async (): Promise<void> => {
      const result = await listEvalJobs(projectId, datasetId).catch(() => null);
      if (cancelled) return;
      if (result) setJobs(result.jobs);
      const active = result ? result.jobs.some(isActive) : wasActive;
      if (wasActive && !active) finished.current();
      wasActive = active;
      timer = window.setTimeout(() => void load(), active ? JOBS_MS : JOBS_IDLE_MS);
    };
    void load();
    return () => { cancelled = true; window.clearTimeout(timer); };
  }, [projectId, datasetId, turn]);
  return { jobs, refresh: useCallback(() => setTurn((value) => value + 1), []) };
}
