/**
 * Lifecycle utility tests.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { DragStateMachine, TimerManager, EventListenerManager, AsyncTaskTracker } from '../scripts/platform/lifecycle.js';

describe('DragStateMachine', () => {
    let stateMachine;

    beforeEach(() => {
        vi.useFakeTimers();
        stateMachine = new DragStateMachine(150);
    });

    afterEach(() => {
        stateMachine.destroy();
        vi.useRealTimers();
    });

    describe('State Transitions', () => {
        it('should start in idle state', () => {
            expect(stateMachine.isIdle).toBe(true);
            expect(stateMachine.canOperate).toBe(true);
        });

        it('should transition to dragging on startDrag', () => {
            const result = stateMachine.startDrag();

            expect(result).toBe(true);
            expect(stateMachine.isDragging).toBe(true);
            expect(stateMachine.canOperate).toBe(false);
        });

        it('should transition to cooldown on endDrag', () => {
            stateMachine.startDrag();
            const result = stateMachine.endDrag();

            expect(result).toBe(true);
            expect(stateMachine.isDragging).toBe(false);
            expect(stateMachine.canOperate).toBe(false);
        });

        it('should transition to idle after cooldown period', () => {
            stateMachine.startDrag();
            stateMachine.endDrag();

            vi.advanceTimersByTime(150);

            expect(stateMachine.isIdle).toBe(true);
            expect(stateMachine.canOperate).toBe(true);
        });

        it('should not start drag during cooldown', () => {
            stateMachine.startDrag();
            stateMachine.endDrag();

            const result = stateMachine.startDrag();

            expect(result).toBe(false);
            expect(stateMachine.isDragging).toBe(false);
            expect(stateMachine.canOperate).toBe(false);
        });

        it('should not start drag during dragging', () => {
            stateMachine.startDrag();

            const result = stateMachine.startDrag();

            expect(result).toBe(false);
            expect(stateMachine.isDragging).toBe(true);
        });

        it('should not end drag from idle', () => {
            const result = stateMachine.endDrag();

            expect(result).toBe(false);
            expect(stateMachine.isIdle).toBe(true);
        });
    });

    describe('Reset', () => {
        it('should reset to idle from any state', () => {
            stateMachine.startDrag();
            stateMachine.reset();

            expect(stateMachine.isIdle).toBe(true);
        });

        it('should clear cooldown timer on reset', () => {
            stateMachine.startDrag();
            stateMachine.endDrag();
            stateMachine.reset();

            vi.advanceTimersByTime(150);

            expect(stateMachine.isIdle).toBe(true);
        });
    });

    describe('Subscriptions', () => {
        it('should notify listeners on state change', () => {
            const listener = vi.fn();
            stateMachine.subscribe(listener);

            stateMachine.startDrag();

            expect(listener).toHaveBeenCalledWith('dragging');
        });

        it('should allow unsubscription', () => {
            const listener = vi.fn();
            const unsubscribe = stateMachine.subscribe(listener);

            unsubscribe();
            stateMachine.startDrag();

            expect(listener).not.toHaveBeenCalled();
        });

        it('should rethrow listener errors', () => {
            stateMachine.subscribe(() => {
                throw new Error('listener failed');
            });

            expect(() => stateMachine.startDrag()).toThrow('listener failed');
            expect(stateMachine.isDragging).toBe(true);
        });
    });

    describe('Destroy', () => {
        it('should clear all timers and listeners on destroy', () => {
            const listener = vi.fn();
            stateMachine.subscribe(listener);
            stateMachine.startDrag();
            stateMachine.endDrag();

            stateMachine.destroy();

            expect(stateMachine.isIdle).toBe(true);
            vi.advanceTimersByTime(150);
        });
    });
});

describe('TimerManager', () => {
    let timerManager;

    beforeEach(() => {
        vi.useFakeTimers();
        timerManager = new TimerManager();
    });

    afterEach(() => {
        timerManager.destroy();
        vi.useRealTimers();
    });

    describe('setTimeout', () => {
        it('should execute callback after delay', () => {
            const callback = vi.fn();

            timerManager.setTimeout('test', callback, 100);

            expect(callback).not.toHaveBeenCalled();

            vi.advanceTimersByTime(100);

            expect(callback).toHaveBeenCalledTimes(1);
        });

        it('should replace existing timer with same name', () => {
            const callback1 = vi.fn();
            const callback2 = vi.fn();

            timerManager.setTimeout('test', callback1, 100);
            timerManager.setTimeout('test', callback2, 100);

            vi.advanceTimersByTime(100);

            expect(callback1).not.toHaveBeenCalled();
            expect(callback2).toHaveBeenCalledTimes(1);
        });

        it('should clear timer by name', () => {
            const callback = vi.fn();

            timerManager.setTimeout('test', callback, 100);
            timerManager.clearTimeout('test');

            vi.advanceTimersByTime(100);

            expect(callback).not.toHaveBeenCalled();
        });

        it('should report hasTimeout correctly', () => {
            expect(timerManager.hasTimeout('test')).toBe(false);

            timerManager.setTimeout('test', () => { }, 100);

            expect(timerManager.hasTimeout('test')).toBe(true);

            vi.advanceTimersByTime(100);

            expect(timerManager.hasTimeout('test')).toBe(false);
        });
    });

    describe('clearTimeoutsWithPrefix', () => {
        it('should clear all timers with prefix', () => {
            const callback1 = vi.fn();
            const callback2 = vi.fn();
            const callback3 = vi.fn();

            timerManager.setTimeout('deleteItem_1', callback1, 100);
            timerManager.setTimeout('deleteItem_2', callback2, 100);
            timerManager.setTimeout('other', callback3, 100);

            timerManager.clearTimeoutsWithPrefix('deleteItem_');

            vi.advanceTimersByTime(100);

            expect(callback1).not.toHaveBeenCalled();
            expect(callback2).not.toHaveBeenCalled();
            expect(callback3).toHaveBeenCalledTimes(1);
        });
    });

    describe('Destroy', () => {
        it('should not execute callbacks after destroy', () => {
            const callback = vi.fn();

            timerManager.setTimeout('test', callback, 100);
            timerManager.destroy();

            vi.advanceTimersByTime(100);

            expect(callback).not.toHaveBeenCalled();
        });

        it('should not accept new timers after destroy', () => {
            timerManager.destroy();

            const result = timerManager.setTimeout('test', () => { }, 100);

            expect(result).toBe(false);
        });
    });
});

describe('EventListenerManager', () => {
    let eventManager;
    let element;

    beforeEach(() => {
        eventManager = new EventListenerManager();
        element = document.createElement('div');
        document.body.appendChild(element);
    });

    afterEach(() => {
        eventManager.destroy();
        element.remove();
    });

    it('should add event listener', () => {
        const handler = vi.fn();

        eventManager.add(element, 'click', handler);
        element.click();

        expect(handler).toHaveBeenCalledTimes(1);
    });

    it('should return remove function', () => {
        const handler = vi.fn();

        const remove = eventManager.add(element, 'click', handler);
        remove();
        element.click();

        expect(handler).not.toHaveBeenCalled();
    });

    it('should remove all listeners on destroy', () => {
        const handler1 = vi.fn();
        const handler2 = vi.fn();

        eventManager.add(element, 'click', handler1);
        eventManager.add(element, 'click', handler2);
        eventManager.destroy();

        element.click();

        expect(handler1).not.toHaveBeenCalled();
        expect(handler2).not.toHaveBeenCalled();
    });
});

describe('AsyncTaskTracker', () => {
    let tracker;

    beforeEach(() => {
        tracker = new AsyncTaskTracker();
    });

    afterEach(() => {
        tracker.destroy();
    });

    it('should create task with valid id and signal', () => {
        const task = tracker.createTask();

        expect(task.id).toBeGreaterThan(0);
        expect(task.signal).toBeInstanceOf(AbortSignal);
        expect(task.isValid()).toBe(true);
    });

    it('should complete task', () => {
        const task = tracker.createTask();

        tracker.completeTask(task.id);
        expect(task.isValid()).toBe(false);
    });

    it('should cancel task', () => {
        const task = tracker.createTask();

        tracker.cancelTask(task.id);

        expect(task.isValid()).toBe(false);
        expect(task.signal.aborted).toBe(true);
    });

    it('should abort all tasks on destroy', () => {
        const task1 = tracker.createTask();
        const task2 = tracker.createTask();

        tracker.destroy();

        expect(task1.signal.aborted).toBe(true);
        expect(task2.signal.aborted).toBe(true);
    });

    it('should return invalid task after destroy', () => {
        tracker.destroy();

        const task = tracker.createTask();

        expect(task.id).toBe(-1);
        expect(task.isValid()).toBe(false);
        expect(task.signal.aborted).toBe(true);
    });
});
