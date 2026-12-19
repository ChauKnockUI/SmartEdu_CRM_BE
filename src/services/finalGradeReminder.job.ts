import { adminPrisma } from '../database/admin-db';
import { runWithTenant } from '../database/tenant-context';
import { ensureClassStatusesCurrent } from './classStatus.service';
import { finalGradeReminderService } from './finalGradeReminder.service';

const localHour = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Ho_Chi_Minh', hour: '2-digit', hourCycle: 'h23',
});

export function startFinalGradeReminderJob() {
    let pending: Promise<void> | undefined;
    let stopped = false;
    const scan = () => {
        const now = new Date();
        if (stopped || pending || Number(localHour.format(now)) < 8) return;
        pending = (async () => {
            const tenants = await adminPrisma.tenant.findMany({
                where: { status: { in: ['active', 'trial'] } }, select: { id: true },
            });
            for (const tenant of tenants) {
                if (stopped) break;
                try {
                    await runWithTenant(tenant.id, async () => {
                        await ensureClassStatusesCurrent(now);
                        for (const { id } of await finalGradeReminderService.pendingAutomatic(now)) {
                            if (stopped) break;
                            await finalGradeReminderService.send(id, true, now);
                        }
                    });
                } catch (error) { console.error('[FinalGradeReminder] Tenant scan failed', tenant.id, error); }
            }
        })().catch(error => console.error('[FinalGradeReminder]', error)).finally(() => { pending = undefined; });
    };
    const initial = setTimeout(scan, 30_000);
    const interval = setInterval(scan, 15 * 60_000);
    initial.unref(); interval.unref();
    return async () => {
        stopped = true;
        clearTimeout(initial); clearInterval(interval);
        await pending;
    };
}
