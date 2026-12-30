import { parentPort, workerData } from 'node:worker_threads';
import { reportHasVideo } from './report-video.js';

parentPort?.postMessage(reportHasVideo(workerData.content, workerData.format));
