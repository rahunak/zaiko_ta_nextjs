'use server';

import { redirect } from 'next/navigation';

import { requireUser, revokeSessionById } from '@/lib/auth/session';
import { withQuery } from '@/lib/url';

/**
 * Точечный отзыв сессии со страницы «Сессии».
 *
 * `revokeSessionById` удаляет строку только вместе с `user_id` текущего
 * администратора, поэтому подменённый `sessionId` чужую сессию не тронет.
 */
export async function revokeSessionAction(formData: FormData): Promise<void> {
  const user = await requireUser();
  const sessionId = Number(String(formData.get('sessionId') ?? ''));

  if (!Number.isFinite(sessionId) || sessionId <= 0) {
    redirect(withQuery('/admin/sessions', { error: 'invalid_session' }));
  }

  const removed = await revokeSessionById(user.id, sessionId);
  redirect(
    removed
      ? withQuery('/admin/sessions', { revoked: '1' })
      : withQuery('/admin/sessions', { error: 'not_found' }),
  );
}
