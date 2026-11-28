<?php

namespace App\Http\Controllers;

class PostController extends Controller
{
    public function __construct()
    {
        $this->middleware('auth')->except(['index', 'show']);
        $this->middleware('log.requests');
    }

    public function index()
    {
    }

    public function show($post)
    {
    }

    public function publish($post)
    {
    }
}
