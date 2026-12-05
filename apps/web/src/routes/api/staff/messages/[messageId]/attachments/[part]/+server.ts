import { env } from 'cloudflare:workers';
import { handleStaffAttachment } from '#lib/server/mail-api.ts';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = ({ request, params }) => handleStaffAttachment(request, env, params.messageId, params.part);
