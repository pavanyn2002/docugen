<?php

use App\Jobs\SendInvoice;
use Illuminate\Support\Facades\Schedule;

Schedule::command('reports:daily')->dailyAt('02:30');
Schedule::command('queue:prune')->cron('*/15 * * * *');
Schedule::job(new SendInvoice)->everyFiveMinutes();
Schedule::command($dynamic)->hourly();
