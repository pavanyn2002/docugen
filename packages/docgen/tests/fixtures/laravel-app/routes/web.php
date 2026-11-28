<?php

use App\Http\Controllers\PostController;
use Illuminate\Support\Facades\Route;

/*
 | Route::get('/in-block-comment', fn () => 'no');
 */

// Route::get('/in-line-comment', fn () => 'no');

Route::get('/', function () {
    return view('welcome');
});

Route::view('/about', 'about');
Route::redirect('/old-home', '/');

Route::resource('posts', PostController::class)->except(['destroy']);

Route::middleware(['auth', 'verified'])->prefix('dashboard')->name('dashboard.')->group(function () {
    Route::get('/', [PostController::class, 'index']);
    Route::post('/posts/{post}/publish', [PostController::class, 'publish'])
        ->middleware('can:publish,post')
        ->withoutMiddleware('verified');

    Route::controller(PostController::class)->group(function () {
        Route::get('/drafts/{post?}', 'drafts');
    });
});

Route::group(['prefix' => 'legacy', 'middleware' => 'throttle:60,1'], function () {
    Route::match(['get', 'post'], 'search', 'SearchController@run');
    Route::any('ping', 'PingController@handle');
});

Route::prefix($tenantPrefix)->group(function () {
    Route::get('/tenant-home', [PostController::class, 'index']);
});

Route::get('/reports/' . $name, [PostController::class, 'index']);

$banner = "Route::get('/in-a-string', 'Nope@nope');";

Auth::routes();

require __DIR__ . '/auth.php';
