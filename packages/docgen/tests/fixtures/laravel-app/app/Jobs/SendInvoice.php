<?php

namespace App\Jobs;

use Illuminate\Contracts\Queue\ShouldQueue;

class SendInvoice implements ShouldQueue
{
    public $queue = 'billing';

    public function handle(): void
    {
    }
}
