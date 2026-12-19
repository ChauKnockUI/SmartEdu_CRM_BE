import { Router, type Request } from 'express';
import { authorize } from '../middlewares/auth.middleware';
import { finalGradeReminderService } from '../services/finalGradeReminder.service';
import { gradebookService } from '../services/gradebook.service';
import { ApiError } from '../utils/apiError';
import { asyncHandler } from '../utils/asyncHandler';

const router = Router();
const staff = authorize('admin', 'teacher');
const id = (value: unknown) => {
    if (typeof value !== 'string' || !/^[1-9]\d*$/.test(value) || Number(value) > 2147483647)
        throw new ApiError(400, 'Mã tham chiếu không hợp lệ.');
    return Number(value);
};
const actor = (req: Request) => req.user!;

router.get('/schedules/:id/grades', staff, asyncHandler(async (req, res) => {
    res.json({ success: true, data: await gradebookService.session(id(req.params.id), actor(req)) });
}));
router.put('/schedules/:id/grades', staff, asyncHandler(async (req, res) => {
    await gradebookService.saveSession(id(req.params.id), actor(req), req.body);
    res.json({ success: true });
}));
router.get('/classes/:id/grades', staff, asyncHandler(async (req, res) => {
    res.json({ success: true, data: await gradebookService.class(id(req.params.id), actor(req)) });
}));
router.put('/classes/:id/grades/:type', staff, asyncHandler(async (req, res) => {
    const { type } = req.params;
    if (type !== 'midterm' && type !== 'final') throw new ApiError(400, 'Loại điểm không hợp lệ.');
    await gradebookService.saveClass(id(req.params.id), type, actor(req), req.body);
    res.json({ success: true });
}));
router.post('/classes/:id/grades/remind', authorize('admin'), asyncHandler(async (req, res) => {
    res.json({ success: true, data: await finalGradeReminderService.send(id(req.params.id)) });
}));
router.post('/classes/:id/grades/lock', staff, asyncHandler(async (req, res) => {
    await gradebookService.lock(id(req.params.id), actor(req));
    res.json({ success: true });
}));
router.delete('/classes/:id/grades/lock', authorize('admin'), asyncHandler(async (req, res) => {
    await gradebookService.unlock(id(req.params.id), actor(req));
    res.json({ success: true });
}));
router.get('/students/me/grades', authorize('student'), asyncHandler(async (req, res) => {
    res.json({ success: true, data: await gradebookService.student(id(req.query.class_id), actor(req).userId) });
}));
router.get('/students/:id/grades', staff, asyncHandler(async (req, res) => {
    res.json({ success: true, data: await gradebookService.studentForStaff(id(req.params.id), id(req.query.class_id), actor(req)) });
}));

export default router;
