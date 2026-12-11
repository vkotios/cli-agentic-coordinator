import { parentPort, workerData } from 'node:worker_threads';
import { hardenedGitPrefix } from '../foreman/git.mjs';

parentPort.postMessage(hardenedGitPrefix(workerData.repo, workerData.baseline));
