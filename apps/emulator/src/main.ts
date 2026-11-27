import 'reflect-metadata';
import { serve } from '@system-integration/service-runtime';
import { createEmulator } from './app';

void serve(() => createEmulator(process.env), 'emulator');
