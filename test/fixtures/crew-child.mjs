// Runs the crew in a separate process so a test can kill it mid-job.
import { createCrew } from "../../src/crew.mjs";
import { createLog } from "../../src/log.mjs";
import { makeWorld } from "./world.mjs";

const world = makeWorld(process.argv[2]);
const log = createLog({ home: world.home, print: () => {} });
await createCrew({ config: world.config, github: world.github, sonar: world.sonar, log, sleep: world.sleep }).start({ maxItems: 1, maxIdle: 2 });
