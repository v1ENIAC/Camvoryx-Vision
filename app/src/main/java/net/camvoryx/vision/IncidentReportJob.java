package net.camvoryx.vision;

import android.app.job.JobParameters;
import android.app.job.JobService;
import java.util.HashSet;
import java.util.Set;
import java.util.concurrent.Executors;
import java.util.concurrent.ExecutorService;

public final class IncidentReportJob extends JobService {
    private static final ExecutorService WORKER = Executors.newSingleThreadExecutor();
    private final Set<JobParameters> active = new HashSet<>();

    @Override public boolean onStartJob(JobParameters parameters) {
        active.add(parameters);
        WORKER.execute(() -> {
            boolean complete = IncidentReports.deliver(this);
            getMainExecutor().execute(() -> {
                if (active.remove(parameters)) {
                    jobFinished(parameters, !complete && parameters.getJobId() == IncidentReports.IMMEDIATE);
                }
            });
        });
        return true;
    }

    @Override public boolean onStopJob(JobParameters parameters) {
        active.remove(parameters);
        return parameters.getJobId() == IncidentReports.IMMEDIATE;
    }
}
