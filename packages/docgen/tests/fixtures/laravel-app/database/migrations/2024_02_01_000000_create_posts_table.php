<?php

use Illuminate\Database\Migrations\Migration;
use Illuminate\Database\Schema\Blueprint;
use Illuminate\Support\Facades\Schema;

return new class extends Migration
{
    public function up(): void
    {
        Schema::create('posts', function (Blueprint $table) {
            $table->id();
            $table->foreignId('user_id')->constrained()->cascadeOnDelete();
            $table->foreignId('editor_id')->nullable()->constrained('users');
            $table->unsignedBigInteger('team_ref');
            $table->string('slug');
            $table->string('legacy_code');
            $table->morphs('subject');
            $table->timestamps();

            $table->unique(['user_id', 'slug']);
            $table->foreign('team_ref')
                ->references('id')
                ->on('teams');
        });

        Schema::create('drafts', function (Blueprint $table) {
            $table->id();
        });
    }

    public function down(): void
    {
        Schema::dropIfExists('posts');
    }
};
