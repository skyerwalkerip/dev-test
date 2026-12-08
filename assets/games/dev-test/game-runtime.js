/*
 * Game builder's runtime (Playground4 gameplan step 6). It runs inside a
 * sandboxed frame (sandbox="allow-scripts", no same origin) whose content
 * security policy allows no network: the page posts the game's files and
 * asset bytes in, and this posts back what happened (errors, logs, deaths,
 * wins, ctx.emit events). Scripts are plain functions (create, update,
 * onCollide) each entity calls with its own ctx.
 */
(function () {
  "use strict";

  var parentWindow = window.parent;
  var EVENT_LIMIT = 300;
  var KEYS = ["LEFT", "RIGHT", "UP", "DOWN", "SPACE", "W", "A", "S", "D", "Z", "X", "ENTER", "SHIFT"];

  function post(message) {
    message.source = "game-runtime";
    // The parent is the only window that can hear this frame; the data is the game's own.
    parentWindow.postMessage(message, "*");
  }

  var game = null;
  var run = null;
  var compiled = {};
  var images = {};
  var audioBytes = {};
  var compileSeq = 0;

  function now() {
    return run ? (performance.now() - run.startedAt) / 1000 : 0;
  }

  function text(value) {
    if (typeof value === "string") return value;
    if (value instanceof Error) return value.message;
    try {
      var json = JSON.stringify(value);
      return json === undefined ? String(value) : json;
    } catch (error) {
      return String(value);
    }
  }

  function report(kind, message, where) {
    if (!run || run.ended) return;
    run.eventCount += 1;
    if (run.eventCount > EVENT_LIMIT) {
      if (!run.dropped) {
        run.dropped = true;
        post({ type: "event", runId: run.id, event: { t: now(), kind: "warn", message: "More than " + EVENT_LIMIT + " events: the rest of this run's are dropped." } });
      }
      return;
    }
    var event = { t: Math.round(now() * 100) / 100, kind: kind, message: String(message).slice(0, 500) };
    if (where) event.where = where;
    post({ type: "event", runId: run.id, event: event });
  }

  // The game's console goes to the run log.
  ["log", "info", "warn", "error"].forEach(function (level) {
    var original = console[level];
    console[level] = function () {
      var parts = Array.prototype.slice.call(arguments).map(text);
      report(level === "error" ? "error" : level === "warn" ? "warn" : "log", parts.join(" "));
      if (original) original.apply(console, arguments);
    };
  });

  /** Where in a script an error came from: "player.js:12". */
  function whereOf(error, fallback) {
    var stack = error && error.stack ? String(error.stack) : "";
    var match = stack.match(/game\/scripts\/([\w-]+)\.js:(\d+)(?::\d+)?/);
    return match ? match[1] + ".js:" + Math.max(1, Number(match[2]) - 1) : fallback;
  }

  window.addEventListener("error", function (event) {
    var where = event.filename && /game\/scripts\//.test(event.filename)
      ? event.filename.replace(/^.*game\/scripts\//, "") + ":" + Math.max(1, event.lineno - 1)
      : undefined;
    report("error", event.message || "Error", where);
  });
  window.addEventListener("unhandledrejection", function (event) {
    report("error", "Unhandled promise rejection: " + text(event.reason));
  });

  /**
   * A script as a factory: each entity calls it for its own hooks, so a
   * script's top-level variables belong to that entity. Compiled as an inline
   * script so a syntax error reports its line.
   */
  function compile(name, code) {
    var key = "__gameScript" + (compileSeq += 1);
    var element = document.createElement("script");
    element.textContent =
      "window." + key + " = function (ctx) {\n" + code +
      "\n;return { create: typeof create === 'function' ? create : null, update: typeof update === 'function' ? update : null, onCollide: typeof onCollide === 'function' ? onCollide : null };\n};\n//# sourceURL=game/scripts/" + name + ".js";
    var failure = null;
    var previous = window.onerror;
    window.onerror = function (message, source, line) {
      failure = String(message).replace(/^Uncaught /, "").replace(/Failed to execute '\w+' on '\w+': /, "") + " (" + name + ".js line " + Math.max(1, (line || 1) - 1) + ")";
      return true;
    };
    document.head.appendChild(element);
    window.onerror = previous;
    element.remove();
    var factory = window[key];
    try {
      delete window[key];
    } catch (error) {
      window[key] = undefined;
    }
    if (failure) return { error: failure };
    if (typeof factory !== "function") return { error: name + ".js did not compile." };
    return { factory: factory };
  }

  function colorInt(value, fallback) {
    return /^#[0-9a-fA-F]{6}$/.test(value || "") ? parseInt(value.slice(1), 16) : fallback;
  }

  function loadImage(path, bytes, mime) {
    return new Promise(function (resolve) {
      var url = URL.createObjectURL(new Blob([bytes], { type: mime || "image/png" }));
      var image = new Image();
      image.onload = function () {
        resolve(image);
      };
      image.onerror = function () {
        report("warn", "Could not read the image " + path + ".");
        resolve(null);
      };
      image.src = url;
    });
  }

  // ----- The scene: builds a GameRuntimeScene and runs its scripts -----

  function makeScene(bundle) {
    var PlayScene = new Phaser.Class({
      Extends: Phaser.Scene,
      initialize: function PlayScene() {
        Phaser.Scene.call(this, { key: "play" });
      },

      create: function (data) {
        var scene = this;
        var def = bundle.scenes[data.name];
        scene.def = def;
        scene.startedAt = performance.now();
        scene.entities = {};
        scene.list = [];
        scene.tagged = {};
        scene.pairs = {};
        scene.over = false;
        scene.keysDown = {};
        scene.keysPrev = {};
        if (run) {
          run.scene = def.name;
          run.sceneRef = scene;
        }

        scene.cameras.main.setBackgroundColor(def.background);
        scene.cameras.main.setBounds(0, 0, def.width, def.height);
        scene.cameras.main.setZoom(def.camera.zoom);
        scene.physics.world.setBounds(0, 0, def.width, def.height);
        scene.physics.world.setBoundsCollision(true, true, true, false);
        scene.physics.world.gravity.y = def.gravity;

        Object.keys(images).forEach(function (path) {
          if (images[path] && !scene.textures.exists(path)) scene.textures.addImage(path, images[path]);
        });
        // Sprite sheets: the image cut into frames ("sheet:<name>"), and each animation as "<sheet>:<animation>".
        var sheets = bundle.settings.sheets || {};
        Object.keys(sheets).forEach(function (name) {
          var sheet = sheets[name];
          var key = "sheet:" + name;
          if (!images[sheet.image]) {
            report("warn", "Sheet " + name + ": the image " + sheet.image + " is not loaded.");
            return;
          }
          if (!scene.textures.exists(key)) {
            scene.textures.addSpriteSheet(key, images[sheet.image], {
              frameWidth: sheet.frameWidth,
              frameHeight: sheet.frameHeight,
              margin: sheet.margin || 0,
              spacing: sheet.spacing || 0,
            });
          }
          var count = scene.textures.get(key).frameTotal - 1;
          Object.keys(sheet.animations).forEach(function (animation) {
            var anim = sheet.animations[animation];
            var animKey = name + ":" + animation;
            if (scene.anims.exists(animKey)) return;
            var frames = anim.frames.filter(function (frame) {
              return frame < count;
            });
            if (frames.length < anim.frames.length) {
              report("warn", "Sheet " + name + " has " + count + " frames; animation " + animation + " names frames past them.");
            }
            if (frames.length === 0) return;
            scene.anims.create({
              key: animKey,
              frames: frames.map(function (frame) {
                return { key: key, frame: frame };
              }),
              frameRate: anim.fps,
              repeat: anim.loop ? -1 : 0,
            });
          });
        });
        Object.keys(audioBytes).forEach(function (path) {
          if (scene.cache.audio.exists(path) || !scene.sound.context) return;
          scene.sound.context.decodeAudioData(audioBytes[path].slice(0)).then(
            function (buffer) {
              if (!scene.cache.audio.exists(path)) scene.cache.audio.add(path, buffer);
            },
            function () {
              report("warn", "Could not decode the sound " + path + ".");
            }
          );
        });

        scene.realKeys = scene.input.keyboard
          ? scene.input.keyboard.addKeys(KEYS.join(","), true, false)
          : {};
        // A tap shorter than a frame still counts as down for one frame (a quick jump is not lost).
        scene.tapped = {};
        Object.keys(scene.realKeys).forEach(function (name) {
          scene.realKeys[name].on("down", function () {
            scene.tapped[name] = true;
          });
        });

        def.entities.forEach(function (spec) {
          scene.spawnEntity(spec);
        });
        if (def.camera.follow && scene.entities[def.camera.follow]) {
          scene.cameras.main.startFollow(scene.entities[def.camera.follow].object, true, 0.15, 0.15);
        }
        scene.list.slice().forEach(function (entity) {
          scene.callHook(entity, "create");
        });
        report("scene", "Scene " + def.name + " started (" + def.entities.length + " entities).");
      },

      spawnEntity: function (spec) {
        var scene = this;
        var object;
        var kind = spec.kind;
        if (kind === "sprite" && spec.sheet && scene.textures.exists("sheet:" + spec.sheet)) {
          object = scene.add.sprite(spec.x, spec.y, "sheet:" + spec.sheet, spec.frame || 0);
          object.setDisplaySize(spec.w, spec.h);
          if (spec.animation) {
            if (scene.anims.exists(spec.sheet + ":" + spec.animation)) object.play(spec.sheet + ":" + spec.animation);
            else report("warn", spec.id + ": sheet " + spec.sheet + " has no animation " + spec.animation + ".");
          }
        } else if (kind === "sprite" && spec.asset && scene.textures.exists(spec.asset)) {
          object = scene.add.image(spec.x, spec.y, spec.asset);
          object.setDisplaySize(spec.w, spec.h);
        } else if (kind === "circle") {
          object = scene.add.circle(spec.x, spec.y, Math.min(spec.w, spec.h) / 2, colorInt(spec.color, 0x8a93a6));
        } else if (kind === "text") {
          object = scene.add.text(spec.x, spec.y, spec.text, { fontSize: spec.fontSize + "px", color: spec.color, fontFamily: "system-ui, sans-serif" });
          object.setOrigin(0.5);
        } else if (kind === "zone") {
          object = scene.add.zone(spec.x, spec.y, spec.w, spec.h);
        } else {
          if (kind === "sprite") {
            report("warn", spec.id + ": " + (spec.sheet ? "the sheet " + spec.sheet : "the image " + (spec.asset || "(none)")) + " is not loaded; drawn as a box.");
          }
          object = scene.add.rectangle(spec.x, spec.y, spec.w, spec.h, colorInt(spec.color, 0x8a93a6));
        }
        object.setDepth(spec.depth || 0);
        var body = spec.body;
        if (body === "none" && (spec.collides.length > 0 || spec.overlaps.length > 0)) body = "static";
        if (body === "static") {
          scene.physics.add.existing(object, true);
        } else if (body === "dynamic") {
          scene.physics.add.existing(object, false);
          object.body.setAllowGravity(spec.gravity !== false);
          object.body.setBounce(spec.bounce || 0);
          object.body.setCollideWorldBounds(true);
        }
        var entity = {
          id: spec.id,
          spec: spec,
          object: object,
          alive: true,
          hooks: null,
          ctx: null,
          broken: false,
        };
        scene.entities[spec.id] = entity;
        scene.list.push(entity);
        if (spec.tag) {
          (scene.tagged[spec.tag] = scene.tagged[spec.tag] || []).push(object);
        }
        object.setData("entity", entity);
        spec.collides.forEach(function (tag) {
          scene.physics.add.collider(object, (scene.tagged[tag] = scene.tagged[tag] || []), scene.touched, null, scene);
        });
        spec.overlaps.forEach(function (tag) {
          scene.physics.add.overlap(object, (scene.tagged[tag] = scene.tagged[tag] || []), scene.touched, null, scene);
        });
        entity.ctx = scene.makeCtx(entity);
        if (spec.script) {
          var script = compiled[spec.script];
          if (!script) {
            report("error", spec.id + " uses script " + spec.script + ", which does not exist.");
          } else if (script.error) {
            entity.broken = true;
          } else {
            try {
              entity.hooks = script.factory(entity.ctx);
            } catch (error) {
              entity.broken = true;
              report("error", error && error.message ? error.message : text(error), whereOf(error, spec.script + ".js") + " (" + spec.id + ")");
            }
          }
        }
        return entity;
      },

      touched: function (a, b) {
        var first = a.getData && a.getData("entity");
        var second = b.getData && b.getData("entity");
        if (!first || !second || !first.alive || !second.alive) return;
        var key = first.id < second.id ? first.id + "|" + second.id : second.id + "|" + first.id;
        if (this.pairs[key]) return;
        this.pairs[key] = true;
        this.callHook(first, "onCollide", second.ctx.self);
        this.callHook(second, "onCollide", first.ctx.self);
      },

      callHook: function (entity, hook, arg) {
        if (!entity.alive || entity.broken || !entity.hooks || !entity.hooks[hook]) return;
        try {
          entity.hooks[hook](entity.ctx, arg);
        } catch (error) {
          // One report per entity: its hooks stop, the rest of the game goes on.
          entity.broken = true;
          if (run) run.errors += 1;
          report(
            "error",
            (error && error.message ? error.message : text(error)) + " — " + entity.id + "'s script stopped.",
            whereOf(error, entity.spec.script + ".js") + " (" + entity.id + "." + hook + ")"
          );
        }
      },

      wrap: function (entity) {
        var scene = this;
        var object = entity.object;
        var self = {
          id: entity.id,
          tag: entity.spec.tag,
          kind: entity.spec.kind,
          props: entity.spec.props,
          object: object,
          get alive() {
            return entity.alive;
          },
          get x() {
            return object.x;
          },
          set x(value) {
            object.x = value;
            if (object.body && object.body.updateFromGameObject) object.body.updateFromGameObject();
          },
          get y() {
            return object.y;
          },
          set y(value) {
            object.y = value;
            if (object.body && object.body.updateFromGameObject) object.body.updateFromGameObject();
          },
          get vx() {
            return object.body && object.body.velocity ? object.body.velocity.x : 0;
          },
          set vx(value) {
            if (object.body && object.body.setVelocityX) object.body.setVelocityX(value);
          },
          get vy() {
            return object.body && object.body.velocity ? object.body.velocity.y : 0;
          },
          set vy(value) {
            if (object.body && object.body.setVelocityY) object.body.setVelocityY(value);
          },
          get onGround() {
            return Boolean(object.body && (object.body.blocked.down || object.body.touching.down));
          },
          setVelocity: function (x, y) {
            self.vx = x;
            self.vy = y;
          },
          setVelocityX: function (x) {
            self.vx = x;
          },
          setVelocityY: function (y) {
            self.vy = y;
          },
          setText: function (value) {
            if (object.setText) object.setText(String(value));
          },
          setColor: function (value) {
            var color = colorInt(value, null);
            if (color === null) return;
            if (object.setFillStyle) object.setFillStyle(color);
            else if (object.setTint) object.setTint(color);
          },
          setVisible: function (value) {
            object.setVisible(Boolean(value));
          },
          flip: function (value) {
            if (object.setFlipX) object.setFlipX(Boolean(value));
          },
          /** Plays one of its sheet's animations (from the start only when it is not already playing). */
          play: function (name) {
            var sheet = entity.spec.sheet;
            var key = sheet + ":" + name;
            if (!sheet || !object.play) {
              if (!entity.warnedPlay) report("warn", "play(" + text(name) + "): " + entity.id + " has no sheet.", entity.id);
              entity.warnedPlay = true;
              return;
            }
            if (!scene.anims.exists(key)) {
              if (!entity.warnedPlay) report("warn", "play(" + text(name) + "): sheet " + sheet + " has no such animation.", entity.id);
              entity.warnedPlay = true;
              return;
            }
            object.play(key, true);
          },
          /** Stops the animation, on a frame if given. */
          stopAnimation: function (frame) {
            if (object.stop) object.stop();
            if (typeof frame === "number" && object.setFrame) object.setFrame(frame);
          },
          get animation() {
            var current = object.anims && object.anims.currentAnim;
            return current && object.anims.isPlaying ? current.key.slice(current.key.indexOf(":") + 1) : null;
          },
          destroy: function () {
            scene.removeEntity(entity);
          },
        };
        return self;
      },

      removeEntity: function (entity) {
        if (!entity.alive) return;
        entity.alive = false;
        var tag = entity.spec.tag;
        if (tag && this.tagged[tag]) {
          var at = this.tagged[tag].indexOf(entity.object);
          if (at >= 0) this.tagged[tag].splice(at, 1);
        }
        entity.object.destroy();
      },

      makeCtx: function (entity) {
        var scene = this;
        var ctx = {
          props: entity.spec.props,
          // Phaser's arcade body (setVelocityX, blocked.down, ...), or null without one: models reach for it.
          get body() {
            return entity.object.body || null;
          },
          state: {},
          shared: run ? run.shared : {},
          phaser: Phaser,
          scene: scene,
          world: { width: scene.def.width, height: scene.def.height },
          input: {
            isDown: function (key) {
              return Boolean(scene.keysDown[String(key).toUpperCase()]);
            },
            justPressed: function (key) {
              var name = String(key).toUpperCase();
              return Boolean(scene.keysDown[name] && !scene.keysPrev[name]);
            },
            get pointer() {
              var pointer = scene.input.activePointer;
              return { x: pointer.worldX, y: pointer.worldY, down: pointer.isDown };
            },
          },
          get time() {
            return (performance.now() - scene.startedAt) / 1000;
          },
          find: function (id) {
            var found = scene.entities[id];
            return found && found.alive ? found.ctx.self : null;
          },
          findAll: function (tag) {
            return scene.list
              .filter(function (other) {
                return other.alive && other.spec.tag === tag;
              })
              .map(function (other) {
                return other.ctx.self;
              });
          },
          spawn: function (spec) {
            var id = spec && spec.id ? String(spec.id) : (spec && spec.tag ? spec.tag : "spawned") + "-" + (scene.list.length + 1);
            if (scene.entities[id] && scene.entities[id].alive) id = id + "-" + (scene.list.length + 1);
            var full = Object.assign(
              { kind: spec && spec.sheet ? "sprite" : "box", x: 0, y: 0, w: 16, h: 16, color: "#ffffff", asset: null, sheet: null, animation: null, frame: 0, text: "", fontSize: 20, body: "none", gravity: true, bounce: 0, tag: "", collides: [], overlaps: [], script: null, props: {}, depth: 0 },
              spec || {},
              { id: id }
            );
            if (!Array.isArray(full.collides)) full.collides = [];
            if (!Array.isArray(full.overlaps)) full.overlaps = [];
            var made = scene.spawnEntity(full);
            scene.callHook(made, "create");
            return made.ctx.self;
          },
          emit: function (name, data) {
            report("emit", String(name) + (data === undefined ? "" : " " + text(data).slice(0, 200)), entity.id);
          },
          log: function () {
            report("log", Array.prototype.slice.call(arguments).map(text).join(" "), entity.id);
          },
          die: function (reason) {
            scene.finish("died", reason, entity.id);
          },
          win: function (reason) {
            scene.finish("won", reason, entity.id);
          },
          goto: function (name) {
            if (!bundle.scenes[name]) {
              report("error", "goto: there is no scene " + name + ".", entity.id);
              return;
            }
            scene.time.delayedCall(0, function () {
              scene.scene.restart({ name: name });
            });
          },
          restart: function () {
            scene.time.delayedCall(0, function () {
              scene.scene.restart({ name: scene.def.name });
            });
          },
          sound: function (name) {
            var path = bundle.settings.sounds[name] || name;
            if (!scene.cache.audio.exists(path)) {
              report("warn", "No sound " + name + " (game.json sounds lists them).", entity.id);
              return;
            }
            try {
              scene.sound.play(path);
            } catch (error) {
              report("warn", "Could not play " + name + ".", entity.id);
            }
          },
          camera: {
            follow: function (target) {
              var found = typeof target === "string" ? scene.entities[target] : target && scene.entities[target.id];
              if (found) scene.cameras.main.startFollow(found.object, true, 0.15, 0.15);
            },
            shake: function (ms, intensity) {
              scene.cameras.main.shake(ms || 200, intensity || 0.01);
            },
            zoom: function (value) {
              scene.cameras.main.setZoom(value);
            },
          },
        };
        ctx.self = scene.wrap(entity);
        return ctx;
      },

      finish: function (outcome, reason, who) {
        var scene = this;
        if (scene.over) return;
        scene.over = true;
        report(outcome, (reason ? String(reason) : outcome === "died" ? "died" : "won"), who);
        if (!run) return;
        if (run.mode === "playtest") {
          end(outcome);
          return;
        }
        var view = scene.cameras.main;
        var banner = scene.add
          .text(view.worldView.centerX, view.worldView.centerY, outcome === "won" ? "You win!" : "You died", {
            fontSize: "40px",
            color: "#ffffff",
            fontFamily: "system-ui, sans-serif",
            backgroundColor: "#000000aa",
            padding: { x: 18, y: 10 },
          })
          .setOrigin(0.5)
          .setScrollFactor(0)
          .setDepth(1e6);
        banner.setPosition(view.width / 2, view.height / 2);
        if (outcome === "died") {
          scene.time.delayedCall(900, function () {
            scene.scene.restart({ name: scene.def.name });
          });
        } else {
          scene.physics.pause();
        }
      },

      update: function (time, delta) {
        var scene = this;
        if (!run || run.ended) return;
        scene.pairs = {};
        var elapsed = now();
        scene.keysPrev = scene.keysDown;
        scene.keysDown = {};
        KEYS.forEach(function (name) {
          var real = scene.realKeys && scene.realKeys[name] && scene.realKeys[name].isDown;
          var simulated = run.keys.some(function (press) {
            return press.key === name && elapsed >= press.at && elapsed < press.at + press.for;
          });
          scene.keysDown[name] = Boolean(real || simulated || scene.tapped[name]);
        });
        scene.tapped = {};
        if (scene.over) return;
        var dt = Math.min(delta, 100) / 1000;
        scene.list.slice().forEach(function (entity) {
          if (!entity.alive) return;
          scene.callHook(entity, "update", dt);
          // Far below the world: gone, so it does not fall for ever.
          if (entity.alive && entity.object.body && entity.object.y > scene.def.height + 2000) scene.removeEntity(entity);
        });
        if (run.mode === "playtest" && elapsed >= run.seconds) end(run.errors > 0 ? "error" : "timeout");
      },
    });
    return PlayScene;
  }

  function snapshot() {
    var scene = run && run.sceneRef;
    if (!scene || !scene.list) return [];
    return scene.list
      .filter(function (entity) {
        return !/-\d+-\d+$/.test(entity.id);
      })
      .slice(0, 60)
      .map(function (entity) {
        var body = entity.object.body;
        return {
          id: entity.id,
          x: entity.alive ? entity.object.x : 0,
          y: entity.alive ? entity.object.y : 0,
          vx: entity.alive && body && body.velocity ? body.velocity.x : 0,
          vy: entity.alive && body && body.velocity ? body.velocity.y : 0,
          alive: entity.alive,
        };
      });
  }

  function end(outcome) {
    if (!run || run.ended) return;
    var shot = snapshot();
    run.ended = true;
    post({ type: "ended", runId: run.id, outcome: outcome, seconds: Math.round(now() * 100) / 100, snapshot: shot });
    if (game && outcome !== "stopped") game.pause();
  }

  function destroyGame() {
    if (game) {
      try {
        game.destroy(true);
      } catch (error) {
        // A half-built game: nothing more to do.
      }
      game = null;
    }
  }

  async function load(message) {
    if (run && !run.ended) end("stopped");
    destroyGame();
    var bundle = message.bundle;
    run = {
      id: message.runId,
      mode: message.mode === "playtest" ? "playtest" : "play",
      seconds: message.seconds || 5,
      keys: Array.isArray(message.keys) ? message.keys : [],
      startedAt: performance.now(),
      eventCount: 0,
      dropped: false,
      errors: 0,
      ended: false,
      shared: {},
      scene: message.scene,
      sceneRef: null,
    };
    compiled = {};
    Object.keys(bundle.scripts).forEach(function (name) {
      compiled[name] = compile(name, bundle.scripts[name]);
      if (compiled[name].error) {
        run.errors += 1;
        report("error", compiled[name].error, name + ".js");
      }
    });
    images = {};
    audioBytes = {};
    var assets = message.assets || {};
    await Promise.all(
      Object.keys(assets).map(function (path) {
        var asset = assets[path];
        if (asset.kind === "audio") {
          audioBytes[path] = asset.bytes;
          return null;
        }
        return loadImage(path, asset.bytes, asset.mime).then(function (image) {
          images[path] = image;
        });
      })
    );
    var settings = bundle.settings;
    var PlayScene = makeScene(bundle);
    run.startedAt = performance.now();
    game = new Phaser.Game({
      type: Phaser.AUTO,
      parent: "game",
      width: settings.width,
      height: settings.height,
      backgroundColor: settings.background,
      pixelArt: settings.pixelArt,
      banner: false,
      scale: { mode: Phaser.Scale.FIT, autoCenter: Phaser.Scale.CENTER_BOTH },
      physics: { default: "arcade", arcade: { gravity: { x: 0, y: settings.gravity }, debug: false } },
      // A hidden panel still plays (a playtest while the panel is off screen).
      fps: { target: 60, forceSetTimeOut: true },
      input: { keyboard: { target: window } },
      scene: [],
    });
    game.scene.add("play", PlayScene, true, { name: message.scene });
    post({ type: "started", runId: run.id });
  }

  function check(message) {
    var result = compile(message.name, message.code);
    post({ type: "checked", requestId: message.requestId, error: result.error || null });
  }

  window.addEventListener("message", function (event) {
    if (event.source !== parentWindow) return;
    var message = event.data;
    if (!message || typeof message !== "object") return;
    if (message.type === "load") {
      load(message).catch(function (error) {
        report("error", "The game could not start: " + (error && error.message ? error.message : text(error)));
        end("error");
      });
    } else if (message.type === "stop") {
      end("stopped");
      destroyGame();
    } else if (message.type === "check") {
      check(message);
    } else if (message.type === "focus") {
      window.focus();
    }
  });

  window.addEventListener("pointerdown", function () {
    window.focus();
  });

  post({ type: "ready" });

  // An exported game (assets/games/<name>/, step 6b-3): game-data.js set GAME_EXPORT before this
  // script ran. It plays the start scene on its own, with no page around it.
  var exported = window.GAME_EXPORT;
  if (exported && exported.bundle) {
    var media = {};
    Object.keys(exported.media || {}).forEach(function (path) {
      var file = exported.media[path];
      var binary = atob(file.base64);
      var bytes = new Uint8Array(binary.length);
      for (var at = 0; at < binary.length; at += 1) bytes[at] = binary.charCodeAt(at);
      media[path] = { kind: file.kind, mime: file.mime, bytes: bytes.buffer };
    });
    window.addEventListener("pointerdown", function () {
      // Browsers start sound only after a click or a key.
      if (game && game.sound && game.sound.context && game.sound.context.state === "suspended") game.sound.context.resume();
    });
    load({ type: "load", runId: "export", mode: "play", scene: exported.bundle.start, seconds: 0, keys: [], bundle: exported.bundle, assets: media }).catch(function (error) {
      document.body.textContent = "The game could not start: " + (error && error.message ? error.message : String(error));
    });
  }
})();
