import { SetMetadata } from '@nestjs/common';

export const publicRouteKey = Symbol('publicRoute');
export const Public = () => SetMetadata(publicRouteKey, true);
