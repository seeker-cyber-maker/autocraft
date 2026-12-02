// The self-evaluation's detectors by name: what each looks for, in one sentence, and the cause keys it groups evidence under.
// No imports: the docs generator (scripts/gen-docs.ts) renders the table in docs/pipeline.md from these.

export type Detector = "queued-call-idle-runner" | "queued-job" | "jobs-wait-on-calls" | "step-failing" | "idle-repeat"
  | "comment-churn" | "refused-write" | "retries" | "health-stays-on" | "calls-per-merge" | "ci-slow" | "pod-start-slow" | "task-start-gap";

/** What each detector looks for, in one sentence (shown to the model and in the issue). */
export const DETECTOR_RULES: Record<Detector, string> = {
  "queued-call-idle-runner": "A model call stays queued for 30 minutes or more while a ready Task Runner has a free slot.",
  "queued-job": "A job stays queued for an hour or more.",
  "jobs-wait-on-calls": "A job stays queued for an hour or more while every running job waits on a model call queued for 10 minutes or more.",
  "step-failing": "Jobs of one step, or item task runs of one kind, fail 3 or more times in 24 hours with the same error.",
  "idle-repeat": "One step runs 8 or more jobs in 24 hours on one repo that handle and act on nothing.",
  "comment-churn": "One GitHub comment or status action is written 10 or more times on the same item in 24 hours.",
  "refused-write": "One kind of GitHub write fails 3 or more times in 24 hours with the same error.",
  "retries": "One item task runs 5 or more times in 24 hours (work tries and infrastructure retries together).",
  "health-stays-on": "A health check stays in warning or failure for an hour or more.",
  "calls-per-merge": "A pull request merged in the last 7 days took at least 15 model calls and 3 times the median of merged pull requests.",
  "ci-slow": "A build task (AutoCraft CI, a push's build check, a merge car's build) takes over 15 minutes from queued to ended and over 1.5 times the 7-day median of the same repo and step (at least 3 builds).",
  "pod-start-slow": "A build or workspace pod is scheduled or ready more than 3 minutes after its task was claimed.",
  "task-start-gap": "An item task's first model call starts more than 2 minutes after its workspace was ready.",
};

/** The cause keys each detector groups its evidence under: they name the cause, never an item. */
export const CAUSE_KEYS: Record<Detector, string> = {
  "queued-call-idle-runner": "queued-call:<step>",
  "queued-job": "queued-job:<step>",
  "jobs-wait-on-calls": "running-jobs-wait-on-calls",
  "step-failing": "job-failed:<step>:<hash>, task-failed:<kind>:<hash>",
  "idle-repeat": "idle-jobs:<step>",
  "comment-churn": "churn:<action>",
  "refused-write": "write-failed:<action>:<hash>",
  "retries": "retries:<kind>",
  "health-stays-on": "health:<check>",
  "calls-per-merge": "calls-per-merge",
  "ci-slow": "ci-slow:<step>",
  "pod-start-slow": "pod-start:build:<step>, pod-start:workspace:<kind>",
  "task-start-gap": "task-start-gap:<kind>",
};
