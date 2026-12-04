/**
 * Reads with `known` until one delta moves `child` between the outcome sections (versioned-project-state 3.1): both
 * `outcomes` and `settledOutcomes` changed and the child is in the expected one. An unchanged answer keeps the versions;
 * any other delta advances them. Returns the last answer after `rounds` reads, for the caller's assertions.
 */
export async function waitForMove(read: (known: object) => any, known: object, child: string, live: boolean, sleep: (ms: number) => Promise<unknown>, rounds = 5) {
  let answer: any;
  for (let i = 0; i < rounds; i++) {
    answer = read(known);
    const both = answer?.delta === true && answer.changed?.includes("outcomes") && answer.changed.includes("settledOutcomes");
    if (both && (child in (answer.outcomes ?? {})) === live && (child in (answer.settledOutcomes ?? {})) === !live) return answer;
    if (answer?.delta === true) known = answer.sectionVersions;
    if (i < rounds - 1) await sleep(1000);
  }
  return answer;
}
