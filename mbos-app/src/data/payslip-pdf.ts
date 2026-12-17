import { cacheDirectory, createDownloadResumable, deleteAsync } from 'expo-file-system/legacy';
import { accessToken, BASE, deviceId, refreshedAccessToken, versionHeader } from '../sync/api';
import { shareAvailable, shareFile } from '../native/share';

/**
 * "SAVE AS PDF" on the payslip: the office draws the payslip (the same PDF
 * the web opens, `renderPayslipPdf`), the phone downloads it into its cache
 * and hands it to Android's share sheet — save to Files, WhatsApp, Drive,
 * whatever the phone has. Online only: the office holds the paper.
 *
 * Only his own PAID salary answers; anything else is a 404 with a reason.
 */
export const payslipShareAvailable = shareAvailable;

export async function sharePayslip(salaryId: string, monthLabel: string): Promise<{ ok: true } | { ok: false; reason: string }> {
  if (!cacheDirectory) return { ok: false, reason: 'This phone has no space to hold the file.' };
  const token = await accessToken();
  if (!token) return { ok: false, reason: 'Sign in again with signal, then try again.' };
  const target = cacheDirectory + 'payslip-' + salaryId + '.pdf';
  const fetchWith = async (bearer: string) =>
    createDownloadResumable(`${BASE}/api/mbos/my-hr/payslip/${encodeURIComponent(salaryId)}`, target, {
      headers: { authorization: `Bearer ${bearer}`, 'x-mbos-device': await deviceId(), 'x-mbos-app-version': versionHeader() },
    }).downloadAsync();
  try {
    let done = await fetchWith(token);
    if (done && done.status === 401) {
      const fresh = await refreshedAccessToken();
      if (fresh) {
        await deleteAsync(target, { idempotent: true });
        done = await fetchWith(fresh);
      }
    }
    if (!done || done.status !== 200) {
      await deleteAsync(target, { idempotent: true });
      if (done?.status === 404) return { ok: false, reason: 'That payslip is not available to you.' };
      return { ok: false, reason: 'Could not get the payslip. Try again with signal.' };
    }
    return await shareFile({ uri: done.uri, name: `Payslip ${monthLabel}.pdf`, mediaType: 'application/pdf', dialogTitle: 'Save or send your payslip' });
  } catch {
    await deleteAsync(target, { idempotent: true });
    return { ok: false, reason: 'No connection to MahekOne. Try again with signal.' };
  }
}
