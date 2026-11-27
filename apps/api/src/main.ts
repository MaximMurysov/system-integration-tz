import 'reflect-metadata';
import { serve } from '@system-integration/service-runtime';
import { createApi } from './app';

void serve(() => createApi(process.env), 'api');
