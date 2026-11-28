<?php

use Illuminate\Support\Facades\Route;

Route::post('/logout', 'App\Http\Controllers\SessionController@destroy')->middleware('auth');
