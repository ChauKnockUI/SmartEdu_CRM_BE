import 'dotenv/config';
import { env } from './config/env';
import { app } from './app';
import { connectDB, disconnectDB } from './database/db';
import { adminPrisma, disconnectAdminDB } from './database/admin-db';
import { startDropoutRiskJob } from './services/ai/dropoutRisk.job';
import { startFinalGradeReminderJob } from './services/finalGradeReminder.job';

const startServer = async () => {
  try {
    await connectDB();
    // Mở sẵn kết nối quản trị để request đầu tiên không phải chờ bắt tay với database ở xa.
    void adminPrisma.$connect().catch(() => undefined);
    const stopDropoutRiskJob = startDropoutRiskJob();
    const stopFinalGradeReminderJob = startFinalGradeReminderJob();

    const server = app.listen(env.PORT, () => {
      console.log(`Server running at http://localhost:${env.PORT}`);
      console.log(`Environment: ${env.NODE_ENV}`);
    });

    server.on('error', (error: NodeJS.ErrnoException) => {
      if (error.code === 'EADDRINUSE') {
        console.error(
          `Port ${env.PORT} is already in use. Stop the existing process or set PORT to another value in .env.`
        );
        process.exit(1);
      }

      console.error('Server error:', error);
      process.exit(1);
    });

    const shutdown = async (signal: string) => {
      console.log(`\n${signal} received. Shutting down gracefully...`);
      server.close(async () => {
        await Promise.all([stopDropoutRiskJob(), stopFinalGradeReminderJob()]);
        await disconnectDB();
        await disconnectAdminDB();
        console.log('Database disconnected.');
        process.exit(0);
      });
    };

    process.on('SIGTERM', () => shutdown('SIGTERM'));
    process.on('SIGINT', () => shutdown('SIGINT'));
  } catch (err) {
    console.error('Error starting server:', err);
    process.exit(1);
  }
};

startServer();
