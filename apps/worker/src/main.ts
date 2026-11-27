import 'reflect-metadata';
import { serve } from '@system-integration/service-runtime';
import { createWorker } from './app';

void serve(() => createWorker(process.env), 'worker');
