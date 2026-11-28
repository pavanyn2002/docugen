<?php

use Illuminate\Support\Facades\Route;

Route::get('/users', 'Admin\UserController@index');
