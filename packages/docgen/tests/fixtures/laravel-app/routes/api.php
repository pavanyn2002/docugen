<?php

use App\Http\Controllers\Api\OrderController;
use Illuminate\Support\Facades\Route;

Route::middleware('auth:sanctum')->group(function () {
    Route::apiResource('orders', OrderController::class)->only(['index', 'show', 'store']);
    Route::apiResource('orders.items', \App\Http\Controllers\Api\ItemController::class)->only('index');
    Route::get('/me', \App\Http\Controllers\Api\MeController::class);
});

Route::apiResource('order-notes', OrderController::class, ['only' => ['destroy']]);
