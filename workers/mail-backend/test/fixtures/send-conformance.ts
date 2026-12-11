import { defineConformance } from '../../../../contracts/mail-api/src/conformance.ts';
import { startMailHttpFixture } from './mail-http.ts';

defineConformance('mail API with the send path', () => startMailHttpFixture({ send: true }),
  () => startMailHttpFixture({ send: true, fileLinks: { uploads: true } }));
